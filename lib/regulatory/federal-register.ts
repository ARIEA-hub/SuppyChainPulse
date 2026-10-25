/**
 * The United States Federal Register, read over its public JSON API.
 *
 * https://www.federalregister.gov/developers/documentation/api/v1 — US Government work, no key, no
 * stated rate limit. It is the one official rule source of the several this project needs that
 * offers a complete machine interface: EUR-Lex requires registration for its web service, the
 * Indian e-Gazette publishes none, and no US state offers a uniform one. Those remain manual, and
 * the source registry says so rather than implying coverage that does not exist.
 *
 * Only final rules are fetched. A proposed rule has no enforcement date and may never take effect,
 * so telling a supplier to prepare capacity for one would be telling them to prepare for a guess.
 *
 * Nothing here writes a policy. It returns candidates.
 */
import { z } from "zod";

export const FEDERAL_REGISTER_API = "https://www.federalregister.gov/api/v1";

/**
 * Fields are requested explicitly. Asking for everything returns a large payload per document and
 * couples this code to parts of the schema it does not use.
 */
const FIELDS = [
  "document_number",
  "title",
  "abstract",
  "html_url",
  "publication_date",
  "effective_on",
  "agencies",
  "cfr_references",
  "type",
] as const;

const agencySchema = z.object({ name: z.string().nullish(), raw_name: z.string().nullish() });

const cfrReferenceSchema = z.object({
  title: z.union([z.number(), z.string()]).nullish(),
  part: z.union([z.number(), z.string()]).nullish(),
  chapter: z.union([z.number(), z.string()]).nullish(),
});

const documentSchema = z.object({
  document_number: z.string().min(1),
  title: z.string().min(1),
  abstract: z.string().nullish(),
  html_url: z.string().min(1),
  publication_date: z.iso.date(),
  // Absent far more often than you would expect: effective on publication, on a contingency, or
  // in parts. Kept as null rather than defaulted — see the column comment in migration 0022.
  effective_on: z.iso.date().nullish(),
  agencies: z.array(agencySchema).nullish(),
  cfr_references: z.array(cfrReferenceSchema).nullish(),
  type: z.string().nullish(),
});

const responseSchema = z.object({
  count: z.number().int().nonnegative().optional(),
  total_pages: z.number().int().nonnegative().optional(),
  next_page_url: z.string().nullish(),
  results: z.array(documentSchema).optional(),
});

export interface RegulatoryDocument {
  documentNumber: string;
  title: string;
  abstract: string | null;
  url: string;
  publishedOn: string;
  effectiveOn: string | null;
  agencies: string[];
  citations: Array<{ title: string | null; part: string | null; chapter: string | null }>;
  raw: unknown;
}

export class RegulatorySourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RegulatorySourceError";
  }
}

/** Injectable so tests exercise the parsing and paging without a network. */
export type Fetcher = (url: string) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

const REQUEST_TIMEOUT_MS = 30_000;

const defaultFetcher: Fetcher = (url) =>
  fetch(url, {
    headers: {
      // Their documentation asks for an identifying agent, as Nominatim's policy does.
      "user-agent": "SupplyChainPulse/1.0 (regulatory ingestion; contact via application operator)",
      accept: "application/json",
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

const asString = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value).trim() || null;

export interface FetchOptions {
  /** Only documents published on or after this date (ISO). */
  since: string;
  /** Hard cap on documents returned, across pages. */
  limit?: number;
  perPage?: number;
  fetcher?: Fetcher;
  /** Base URL, so a test can point at a fixture server. */
  apiBase?: string;
}

/**
 * Final rules published on or after `since`, oldest first.
 *
 * Oldest first matters for resumption: the poller records the newest publication date it has seen,
 * and a run that fails halfway has still advanced through a contiguous prefix rather than leaving
 * a hole in the middle that the next `since` would skip over.
 */
export async function fetchFinalRules(options: FetchOptions): Promise<RegulatoryDocument[]> {
  const fetcher = options.fetcher ?? defaultFetcher;
  const limit = options.limit ?? 200;
  const perPage = Math.min(options.perPage ?? 100, 1000);
  const base = options.apiBase ?? FEDERAL_REGISTER_API;

  const query = new URLSearchParams({
    per_page: String(perPage),
    order: "oldest",
    "conditions[type][]": "RULE",
    "conditions[publication_date][gte]": options.since,
  });
  for (const field of FIELDS) query.append("fields[]", field);

  const documents: RegulatoryDocument[] = [];
  let url: string | null = `${base}/documents.json?${query.toString()}`;

  while (url !== null && documents.length < limit) {
    const page: { ok: boolean; status: number; text: () => Promise<string> } = await fetcher(url).catch(
      (cause: unknown) => {
        throw new RegulatorySourceError(
          `Federal Register request failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      },
    );
    if (!page.ok) {
      // 404 with no results is how the API answers a window containing nothing, which is not an error.
      if (page.status === 404 && documents.length > 0) break;
      throw new RegulatorySourceError(`Federal Register returned ${page.status}`);
    }

    const body: string = await page.text();
    let parsed: z.infer<typeof responseSchema>;
    try {
      parsed = responseSchema.parse(JSON.parse(body));
    } catch (cause) {
      throw new RegulatorySourceError(
        `Federal Register returned a payload this code does not understand: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }

    for (const result of parsed.results ?? []) {
      // The type filter is a query condition, but a register that changes its filtering would
      // otherwise silently start feeding proposed rules into the queue as if they were final.
      if (result.type !== undefined && result.type !== null && !/^rule$/i.test(result.type)) continue;
      documents.push({
        documentNumber: result.document_number,
        title: result.title.trim(),
        abstract: result.abstract?.trim() || null,
        url: result.html_url,
        publishedOn: result.publication_date,
        effectiveOn: result.effective_on ?? null,
        agencies: (result.agencies ?? [])
          .map((agency) => asString(agency.name) ?? asString(agency.raw_name))
          .filter((name): name is string => name !== null),
        citations: (result.cfr_references ?? []).map((reference) => ({
          title: asString(reference.title),
          part: asString(reference.part),
          chapter: asString(reference.chapter),
        })),
        raw: result,
      });
      if (documents.length >= limit) break;
    }

    url = parsed.next_page_url ?? null;
  }

  return documents;
}
