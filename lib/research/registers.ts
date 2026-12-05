/**
 * Asking the issuing body what it says now.
 *
 * Everything this system holds about a rule was copied from a register at some moment. Registers
 * correct documents after publication — the Federal Register's own API carries a `corrections` list
 * — so a stored title or effective date is a statement about the past. This re-fetches one document
 * by its number and reports what the register says today, so the two can be compared.
 *
 * Three outcomes, kept strictly apart because collapsing them is the mistake this project has made
 * before (a blocked DNS lookup once reported github.com as having no SPF record):
 *
 *   found           the register answered, and here is what it says
 *   not found       the register answered and has no such document. A finding, and a serious one.
 *   unavailable     we could not ask, or could not understand the answer. Says nothing about the
 *                   document. Thrown as `RegisterUnavailable`, never returned as "not found".
 *
 * Both lookups were verified against the live registers on 2026-11-11, not assumed:
 *   - Federal Register: `GET /documents/{number}.json` — 404 when the number does not exist.
 *   - EUR-Lex: a CELLAR SPARQL query bounded by the publication date. Filtering by CELEX alone scans
 *     millions of works; with the date it answers in under a second, and zero rows means not found.
 */
import { z } from "zod";
import { CELLAR_SPARQL, isRealDate, type Fetcher } from "@/lib/regulatory/eurlex";
import { FEDERAL_REGISTER_API } from "@/lib/regulatory/federal-register";

export interface RegisterRecord {
  found: boolean;
  title: string | null;
  publishedOn: string | null;
  /** Every real effective date the register gives, earliest first. More than one means staged. */
  effectiveDates: string[];
  url: string | null;
  /**
   * Corrections the register lists against the document, or null where it does not say. Null is not
   * zero: CELLAR carries corrigenda as separate works, which this does not count.
   */
  corrections: number | null;
}

export interface RegisterRef {
  sourceCode: string;
  documentNumber: string;
  publishedOn: string | null;
  apiBase: string | null;
}

export class RegisterUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RegisterUnavailable";
  }
}

export type RegisterLookup = (ref: RegisterRef) => Promise<RegisterRecord>;

const REQUEST_TIMEOUT_MS = 30_000;

const defaultFetcher: Fetcher = (url) =>
  fetch(url, {
    headers: {
      accept: "application/json, application/sparql-results+json",
      "user-agent": "SupplyChainPulse/1.0 (claim verification; contact via application operator)",
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

const asUnavailable = (what: string) => (cause: unknown) => {
  throw new RegisterUnavailable(`${what}: ${cause instanceof Error ? cause.message : String(cause)}`);
};

// -----------------------------------------------------------------------------------------------
// Federal Register
// -----------------------------------------------------------------------------------------------

const FR_FIELDS = ["document_number", "title", "publication_date", "effective_on", "html_url", "corrections"];

const federalSchema = z.object({
  document_number: z.string(),
  title: z.string(),
  publication_date: z.iso.date(),
  effective_on: z.iso.date().nullish(),
  html_url: z.string(),
  corrections: z.array(z.unknown()).nullish(),
});

async function lookupFederalRegister(ref: RegisterRef, fetcher: Fetcher): Promise<RegisterRecord> {
  const query = FR_FIELDS.map((field) => `fields[]=${encodeURIComponent(field)}`).join("&");
  const url = `${ref.apiBase ?? FEDERAL_REGISTER_API}/documents/${encodeURIComponent(ref.documentNumber)}.json?${query}`;

  const response = await fetcher(url).catch(asUnavailable("Federal Register request failed"));
  if (response.status === 404) {
    return { found: false, title: null, publishedOn: null, effectiveDates: [], url: null, corrections: null };
  }
  if (!response.ok) throw new RegisterUnavailable(`Federal Register returned ${response.status}`);

  try {
    const document = federalSchema.parse(JSON.parse(await response.text()));
    return {
      found: true,
      title: document.title,
      publishedOn: document.publication_date,
      effectiveDates: document.effective_on ? [document.effective_on] : [],
      url: document.html_url,
      corrections: document.corrections?.length ?? 0,
    };
  } catch (cause) {
    throw new RegisterUnavailable(
      `Federal Register returned a payload this code does not understand: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

// -----------------------------------------------------------------------------------------------
// EUR-Lex (CELLAR)
// -----------------------------------------------------------------------------------------------

const cellarSchema = z.object({
  results: z.object({
    bindings: z.array(
      z.object({
        date: z.object({ value: z.string() }),
        title: z.object({ value: z.string() }),
        eif: z.object({ value: z.string() }).optional(),
      }),
    ),
  }),
});

const SAFE_CELEX = /^[0-9A-Z]{5,20}$/;
const SAFE_DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

/** How far before the entered date to look for an act's document date. */
export const EU_DATE_WINDOW_DAYS = 60;

const daysBefore = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);

/** One CELLAR question. `dateFilter` is built only from values already checked against SAFE_DATE. */
async function queryCellar(ref: RegisterRef, fetcher: Fetcher, dateFilter: string): Promise<z.infer<typeof cellarSchema>["results"]["bindings"]> {
  const query = `
PREFIX cdm: <http://publications.europa.eu/ontology/cdm#>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
SELECT DISTINCT ?date ?eif ?title WHERE {
  ?work cdm:resource_legal_id_celex ?c .
  ?work cdm:work_date_document ?date .
  FILTER(${dateFilter})
  FILTER(STR(?c) = "${ref.documentNumber}")
  OPTIONAL { ?work cdm:resource_legal_date_entry-into-force ?eif }
  ?e cdm:expression_belongs_to_work ?work .
  ?e cdm:expression_uses_language <http://publications.europa.eu/resource/authority/language/ENG> .
  ?e cdm:expression_title ?title .
}`.trim();

  const url = `${ref.apiBase ?? CELLAR_SPARQL}?${new URLSearchParams({ query, format: "application/sparql-results+json" }).toString()}`;
  const response = await fetcher(url).catch(asUnavailable("CELLAR request failed"));
  if (!response.ok) throw new RegisterUnavailable(`CELLAR returned ${response.status}`);

  try {
    return cellarSchema.parse(JSON.parse(await response.text())).results.bindings;
  } catch (cause) {
    throw new RegisterUnavailable(
      `CELLAR returned a payload this code does not understand: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

async function lookupEurLex(ref: RegisterRef, fetcher: Fetcher): Promise<RegisterRecord> {
  if (ref.publishedOn === null || !SAFE_DATE.test(ref.publishedOn)) {
    // Without the date the query would scan every work in the repository. Refusing is honest;
    // guessing a window would risk answering "not found" for a document that exists.
    throw new RegisterUnavailable("An EU act can only be re-checked with its publication date, which was not recorded.");
  }
  // The CELEX goes into the query text, so it is validated rather than escaped: a stored value that
  // is not a plain identifier is refused instead of interpolated.
  if (!SAFE_CELEX.test(ref.documentNumber)) {
    throw new RegisterUnavailable(`"${ref.documentNumber}" is not a CELEX number, so it cannot be looked up.`);
  }

  let rows = await queryCellar(ref, fetcher, `?date = "${ref.publishedOn}"^^xsd:date`);

  // CELLAR dates an act by the day it was signed. The Official Journal prints it days or weeks later,
  // and that later date is the one a person is likely to type. So before answering "not found", look
  // at the weeks before the entered date. A hit comes back with the register's own date, so the
  // difference is shown rather than hidden. If this second question fails, the lookup is unavailable:
  // having asked only half of it is not an answer.
  if (rows.length === 0) {
    const from = daysBefore(ref.publishedOn, EU_DATE_WINDOW_DAYS);
    rows = await queryCellar(ref, fetcher, `?date >= "${from}"^^xsd:date && ?date < "${ref.publishedOn}"^^xsd:date`);
  }

  if (rows.length === 0) {
    return { found: false, title: null, publishedOn: null, effectiveDates: [], url: null, corrections: null };
  }
  return {
    found: true,
    title: rows[0].title.value.replace(/ /g, " ").trim(),
    publishedOn: rows[0].date.value.slice(0, 10),
    // CELLAR uses sentinel dates such as 1001-01-01 for "not stated"; they are not dates.
    effectiveDates: [
      ...new Set(
        rows
          .map((row) => row.eif?.value.slice(0, 10))
          .filter((value): value is string => value !== undefined && isRealDate(value)),
      ),
    ].sort(),
    url: `https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:${ref.documentNumber}`,
    corrections: null,
  };
}

// -----------------------------------------------------------------------------------------------

/** One lookup that routes by source. A source with no adapter is "unavailable", never "not found". */
export function createRegisterLookup(options: { fetcher?: Fetcher } = {}): RegisterLookup {
  const fetcher = options.fetcher ?? defaultFetcher;
  return async (ref) => {
    switch (ref.sourceCode) {
      case "US_FEDERAL_REGISTER":
        return lookupFederalRegister(ref, fetcher);
      case "EU_EURLEX":
        return lookupEurLex(ref, fetcher);
      default:
        throw new RegisterUnavailable(`No re-check is built for source ${ref.sourceCode}; its rules are verified by hand.`);
    }
  };
}
