/**
 * EUR-Lex, read over the Publications Office CELLAR SPARQL endpoint.
 *
 * **No registration, no key.** The earlier note in this codebase said EUR-Lex required
 * registration; that is true of the separate SOAP web service and false of this endpoint, which
 * answered an anonymous query on 2026-10-26. Reuse of Commission documents is permitted under
 * Decision 2011/833/EU with the source acknowledged.
 *
 * Two things differ from the Federal Register and both change the mapping:
 *
 * **A work can have several entry-into-force dates.** Regulation (EU) 2026/2202 carries both
 * 2026-10-22 and 2027-10-23, because its articles apply in stages. There is no "the" date, so the
 * earliest is taken and the others are reported alongside it — a staged rule is exactly the kind a
 * supplier needs to plan around, and flattening it to one date would hide the staging rather than
 * represent it. A candidate with more than one never auto-promotes.
 *
 * **Corrigenda look like rules.** A CELEX ending in `R(01)`, `R(02)` and so on is a correction to
 * an earlier act, not a new obligation. They are dropped: telling a supplier to prepare capacity
 * for a typo fix would be worse than saying nothing.
 */
import { z } from "zod";
import type { RegulatoryDocument } from "@/lib/regulatory/federal-register";

export const CELLAR_SPARQL = "https://publications.europa.eu/webapi/rdf/sparql";

/** Regulations and directives. Decisions address named parties and are not market-wide. */
const RESOURCE_TYPES = ["REG", "DIR"] as const;

const bindingSchema = z.object({ value: z.string() });
const rowSchema = z.object({
  celex: bindingSchema,
  date: bindingSchema,
  title: bindingSchema,
  eif: bindingSchema.optional(),
  type: bindingSchema.optional(),
});
const responseSchema = z.object({
  results: z.object({ bindings: z.array(rowSchema) }),
});

export type Fetcher = (url: string) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

const REQUEST_TIMEOUT_MS = 90_000;

const defaultFetcher: Fetcher = (url) =>
  fetch(url, {
    headers: {
      accept: "application/sparql-results+json",
      "user-agent": "SupplyChainPulse/1.0 (regulatory ingestion; contact via application operator)",
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

export class EurLexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EurLexError";
  }
}

/**
 * CELLAR uses sentinel dates where a value is unknown or open-ended: `1001-01-01` appears on acts
 * whose entry into force is not stated, and `9999-12-31` on ones with no end. Regulation (EU)
 * 2026/2108 carries 1001-01-01 alongside three real dates, so taking "the earliest" without this
 * filter would have put the year 1001 into an enforcement date quoted to a supplier.
 */
const PLAUSIBLE_DATE = /^(19[5-9]\d|2[01]\d\d)-\d{2}-\d{2}$/;

export function isRealDate(value: string): boolean {
  return PLAUSIBLE_DATE.test(value.slice(0, 10));
}

/** A CELEX such as `32024R1834R(04)` is a corrigendum to `32024R1834`. */
export function isCorrigendum(celex: string): boolean {
  return /R\(\d+\)$/.test(celex);
}

/** The EUR-Lex page a person would open for a CELEX. */
export function eurLexUrl(celex: string): string {
  return `https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:${encodeURIComponent(celex)}`;
}

function buildQuery(since: string, limit: number): string {
  const types = RESOURCE_TYPES.map(
    (type) => `<http://publications.europa.eu/resource/authority/resource-type/${type}>`,
  ).join(" ");
  return `
PREFIX cdm: <http://publications.europa.eu/ontology/cdm#>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
SELECT DISTINCT ?celex ?date ?eif ?title ?type WHERE {
  VALUES ?type { ${types} }
  ?work cdm:work_has_resource-type ?type .
  ?work cdm:resource_legal_id_celex ?celex .
  ?work cdm:work_date_document ?date .
  OPTIONAL { ?work cdm:resource_legal_date_entry-into-force ?eif }
  ?exp cdm:expression_belongs_to_work ?work .
  ?exp cdm:expression_uses_language <http://publications.europa.eu/resource/authority/language/ENG> .
  ?exp cdm:expression_title ?title .
  FILTER(?date >= "${since}"^^xsd:date)
}
ORDER BY ?date ?celex
LIMIT ${limit}
`.trim();
}

export interface EurLexDocument extends RegulatoryDocument {
  /** Every entry-into-force date the register gave, earliest first. More than one means staged. */
  entryIntoForceDates: string[];
}

export interface FetchOptions {
  since: string;
  /** Rows requested from SPARQL. One act can yield several rows, so this is not a document count. */
  limit?: number;
  fetcher?: Fetcher;
  endpoint?: string;
}

/**
 * Regulations and directives published on or after `since`, oldest first.
 *
 * Rows are folded by CELEX because the OPTIONAL entry-into-force clause multiplies a work by its
 * dates. Folding here rather than in SQL keeps the staging visible.
 */
export async function fetchEuActs(options: FetchOptions): Promise<EurLexDocument[]> {
  const fetcher = options.fetcher ?? defaultFetcher;
  const endpoint = options.endpoint ?? CELLAR_SPARQL;
  const query = buildQuery(options.since, options.limit ?? 400);

  const url = `${endpoint}?${new URLSearchParams({ query, format: "application/sparql-results+json" }).toString()}`;

  const response = await fetcher(url).catch((cause: unknown) => {
    throw new EurLexError(`CELLAR request failed: ${cause instanceof Error ? cause.message : String(cause)}`);
  });
  if (!response.ok) throw new EurLexError(`CELLAR returned ${response.status}`);

  let parsed: z.infer<typeof responseSchema>;
  try {
    parsed = responseSchema.parse(JSON.parse(await response.text()));
  } catch (cause) {
    throw new EurLexError(
      `CELLAR returned a payload this code does not understand: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  const byCelex = new Map<string, EurLexDocument>();
  for (const row of parsed.results.bindings) {
    const celex = row.celex.value;
    if (isCorrigendum(celex)) continue;

    const rowDate = row.eif?.value?.slice(0, 10);
    const eif = rowDate !== undefined && isRealDate(rowDate) ? rowDate : undefined;

    const existing = byCelex.get(celex);
    if (existing !== undefined) {
      if (eif !== undefined && !existing.entryIntoForceDates.includes(eif)) {
        existing.entryIntoForceDates = [...existing.entryIntoForceDates, eif].sort();
        existing.effectiveOn = existing.entryIntoForceDates[0];
      }
      continue;
    }

    const dates = eif === undefined ? [] : [eif];
    byCelex.set(celex, {
      documentNumber: celex,
      title: row.title.value.replace(/ /g, " ").trim(),
      abstract: null, // CELLAR carries no abstract field; the title is the summary.
      url: eurLexUrl(celex),
      publishedOn: row.date.value.slice(0, 10),
      effectiveOn: dates[0] ?? null,
      agencies: ["European Union"],
      // CELEX is not a CFR citation, so the US triage map cannot speak about it. An EU trade map
      // would key off the act's EuroVoc descriptors, which this does not yet request.
      citations: [],
      raw: Object.fromEntries(Object.entries(row).map(([key, binding]) => [key, binding?.value])),
      entryIntoForceDates: dates,
    });
  }

  return [...byCelex.values()].sort((a, b) =>
    a.publishedOn === b.publishedOn ? a.documentNumber.localeCompare(b.documentNumber) : a.publishedOn.localeCompare(b.publishedOn),
  );
}
