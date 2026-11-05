/**
 * What an EU act is *about*, from the register that publishes it.
 *
 * EU acts carry no CFR citation, so the triage the Federal Register gets from one — which body of
 * law a rule amends — had nothing to read, and all nine acts the first poll fetched landed in the
 * review queue as "unknown". This supplies the equivalent: the act's **directory code**.
 *
 * ── What was verified live, and what was not assumed ───────────────────────────────────────────
 *
 * The property names were not guessed. Listing every predicate on a real act (Regulation (EU)
 * 2026/2202) on 2026-11-05 showed the two that matter:
 *
 *   cdm:resource_legal_is_about_concept_directory-code   the Directory of EU legislation in force
 *   cdm:work_is_about_concept_eurovoc                    EuroVoc descriptors
 *
 * Coverage was measured before relying on either. A first count suggested directory codes covered
 * 20 of 141 acts, which would have left most of the queue unclassified. That was wrong: 121 of the
 * 141 were *corrigenda*, which inherit descriptors from the act they correct and are dropped before
 * this runs. Of the real acts, **every one has a directory code** — 20/20 since September, 102/102
 * since March, 187/187 since last November. So directory codes carry the verdict.
 *
 * EuroVoc is kept for the reviewer only. Its descriptors are fine-grained and numerous (eight to ten
 * per act), which makes them good context ("customs regulations, import (EU)") and a poor basis for
 * a verdict — the same reason matching regulatory prose to trade names was abandoned for the CFR
 * table. They are shown in the triage reason and never read by it.
 *
 * Two small queries rather than one, because joining codes to descriptors multiplies every act by
 * (codes × descriptors) rows, which is the kind of query CELLAR times out on.
 */
import { z } from "zod";
import { CELLAR_SPARQL, EurLexError, fetchEuActs, type Fetcher } from "@/lib/regulatory/eurlex";
import type { RegulatorySource } from "@/lib/regulatory/candidates";
import type { RegulatoryDocument } from "@/lib/regulatory/federal-register";
import { EU_DIRECTORY, EU_EUROVOC } from "@/lib/regulatory/scope";

export interface DirectoryCode {
  /** Digits only, as the register writes them: `133014`. */
  code: string;
  /** The register's English label, or null if it has none. */
  label: string | null;
}

export interface Descriptor {
  id: string;
  label: string | null;
}

export interface EuClassification {
  directory: DirectoryCode[];
  eurovoc: Descriptor[];
}

const REQUEST_TIMEOUT_MS = 90_000;

const defaultFetcher: Fetcher = (url) =>
  fetch(url, {
    headers: {
      accept: "application/sparql-results+json",
      "user-agent": "SupplyChainPulse/1.0 (regulatory ingestion; contact via application operator)",
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

const bindingSchema = z.object({ value: z.string() });
const rowSchema = z.object({ celex: bindingSchema, c: bindingSchema, label: bindingSchema.optional() });
const responseSchema = z.object({ results: z.object({ bindings: z.array(rowSchema) }) });

/** The part of a concept URI after the last slash: `.../dir-eu-legal-act/133014` -> `133014`. */
export const conceptId = (uri: string): string => uri.slice(uri.lastIndexOf("/") + 1);

function windowClause(since: string): string {
  // Same selection as `fetchEuActs`: regulations and directives, by document date.
  return `
  VALUES ?type {
    <http://publications.europa.eu/resource/authority/resource-type/REG>
    <http://publications.europa.eu/resource/authority/resource-type/DIR>
  }
  ?work cdm:work_has_resource-type ?type .
  ?work cdm:resource_legal_id_celex ?celex .
  ?work cdm:work_date_document ?date .
  FILTER(?date >= "${since}"^^xsd:date)`;
}

function conceptQuery(since: string, property: string): string {
  return `
PREFIX cdm: <http://publications.europa.eu/ontology/cdm#>
PREFIX skos: <http://www.w3.org/2004/02/skos/core#>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
SELECT DISTINCT ?celex ?c ?label WHERE {${windowClause(since)}
  ?work cdm:${property} ?c .
  OPTIONAL { ?c skos:prefLabel ?label . FILTER(LANG(?label) = "en") }
}`.trim();
}

async function run(query: string, endpoint: string, fetcher: Fetcher): Promise<z.infer<typeof rowSchema>[]> {
  const url = `${endpoint}?${new URLSearchParams({ query, format: "application/sparql-results+json" }).toString()}`;
  const response = await fetcher(url).catch((cause: unknown) => {
    throw new EurLexError(`CELLAR classification request failed: ${cause instanceof Error ? cause.message : String(cause)}`);
  });
  if (!response.ok) throw new EurLexError(`CELLAR classification returned ${response.status}`);
  try {
    return responseSchema.parse(JSON.parse(await response.text())).results.bindings;
  } catch (cause) {
    throw new EurLexError(
      `CELLAR classification returned a payload this code does not understand: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

export interface ClassificationOptions {
  since: string;
  fetcher?: Fetcher;
  endpoint?: string;
}

/**
 * Directory codes and EuroVoc descriptors for every act since a date, keyed by CELEX.
 *
 * Errors propagate. A poll that cannot classify would otherwise ingest every act as "unknown" and
 * report success, which is a quiet way to put the queue's noise back; failing the poll is louder and
 * the scheduled run retries it.
 */
export async function fetchEuClassifications(options: ClassificationOptions): Promise<Map<string, EuClassification>> {
  const fetcher = options.fetcher ?? defaultFetcher;
  const endpoint = options.endpoint ?? CELLAR_SPARQL;
  const byCelex = new Map<string, EuClassification>();
  const entry = (celex: string): EuClassification => {
    let existing = byCelex.get(celex);
    if (existing === undefined) {
      existing = { directory: [], eurovoc: [] };
      byCelex.set(celex, existing);
    }
    return existing;
  };

  for (const row of await run(conceptQuery(options.since, "resource_legal_is_about_concept_directory-code"), endpoint, fetcher)) {
    const target = entry(row.celex.value).directory;
    const code = conceptId(row.c.value);
    if (!target.some((existing) => existing.code === code)) target.push({ code, label: row.label?.value ?? null });
  }
  for (const row of await run(conceptQuery(options.since, "work_is_about_concept_eurovoc"), endpoint, fetcher)) {
    const target = entry(row.celex.value).eurovoc;
    const id = conceptId(row.c.value);
    if (!target.some((existing) => existing.id === id)) target.push({ id, label: row.label?.value ?? null });
  }

  for (const classification of byCelex.values()) {
    classification.directory.sort((a, b) => a.code.localeCompare(b.code));
    classification.eurovoc.sort((a, b) => (a.label ?? a.id).localeCompare(b.label ?? b.id));
  }
  return byCelex;
}

/**
 * The act with its classification attached as citations, in the shape `classifyScope` reads.
 *
 * An act with no classification still gets a marker, with no code in it. Without one its citations
 * would be empty, `classifyScope` would take it for a US rule and explain itself in terms of CFR
 * references — wrong for an EU act and a confusing thing to read in the queue. With it the act
 * triages as `unknown` with a reason that says no directory code was found, and stays in the queue.
 * Absence is never read as irrelevance.
 */
export function withClassification(document: RegulatoryDocument, classification: EuClassification | undefined): RegulatoryDocument {
  if (classification === undefined) {
    return { ...document, citations: [...document.citations, { title: EU_DIRECTORY, part: null, chapter: null }] };
  }
  return {
    ...document,
    citations: [
      ...document.citations,
      ...classification.directory.map((entry) => ({ title: EU_DIRECTORY, part: entry.code, chapter: entry.label })),
      ...classification.eurovoc.map((entry) => ({ title: EU_EUROVOC, part: entry.id, chapter: entry.label })),
    ],
  };
}

export interface EuAdapterOptions {
  fetcher?: Fetcher;
}

/** The EUR-Lex adapter for the scheduler: the acts, with what each is about. */
export function createEuAdapter(options: EuAdapterOptions = {}): {
  fetch(source: RegulatorySource, since: string): Promise<RegulatoryDocument[]>;
} {
  return {
    async fetch(source, since) {
      const endpoint = source.apiBase ?? undefined;
      const acts = await fetchEuActs({ since, limit: 400, endpoint, fetcher: options.fetcher });
      const classifications = await fetchEuClassifications({ since, endpoint, fetcher: options.fetcher });
      return acts.map((act) => withClassification(act, classifications.get(act.documentNumber)));
    },
  };
}
