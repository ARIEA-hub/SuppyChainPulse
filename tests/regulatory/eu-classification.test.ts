/**
 * What an EU act is about: the queries, the join to the acts, and what happens when the register
 * cannot answer.
 *
 * Canned responses are shaped exactly as CELLAR returned them on 2026-11-05, so the parsing is
 * tested against the real thing rather than against what the author imagined it looked like.
 */
import { describe, expect, it } from "vitest";
import {
  conceptId,
  createEuAdapter,
  fetchEuClassifications,
  withClassification,
} from "@/lib/regulatory/eu-classification";
import { EurLexError, type Fetcher } from "@/lib/regulatory/eurlex";
import type { RegulatoryDocument } from "@/lib/regulatory/federal-register";
import type { RegulatorySource } from "@/lib/regulatory/candidates";
import { EU_DIRECTORY, EU_EUROVOC } from "@/lib/regulatory/scope";

const DIR = "http://publications.europa.eu/resource/authority/dir-eu-legal-act";
const EUROVOC = "http://eurovoc.europa.eu";

const binding = (value: string) => ({ value });
const body = (rows: Array<Record<string, string>>) =>
  JSON.stringify({
    results: { bindings: rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, binding(v)]))) },
  });

/** Answers each of the three queries from the SPARQL text it was sent, as CELLAR would. */
function cellar(answers: { acts?: string; directory?: string; eurovoc?: string }): { fetcher: Fetcher; queries: string[] } {
  const queries: string[] = [];
  const fetcher: Fetcher = async (url) => {
    const query = new URL(url).searchParams.get("query") ?? "";
    queries.push(query);
    const text = query.includes("directory-code")
      ? answers.directory
      : query.includes("eurovoc")
        ? answers.eurovoc
        : answers.acts;
    return { ok: true, status: 200, text: async () => text ?? body([]) };
  };
  return { fetcher, queries };
}

const customs = body([
  { celex: "32026R2108", c: `${DIR}/021010`, label: "Common customs territory" },
  { celex: "32026R2108", c: `${DIR}/0220`, label: "Basic customs instruments" },
  { celex: "32026R2108", c: `${DIR}/0220`, label: "Basic customs instruments" }, // a duplicate row, as a join can produce
]);
const customsDescriptors = body([
  { celex: "32026R2108", c: `${EUROVOC}/3156`, label: "customs regulations" },
  { celex: "32026R2108", c: `${EUROVOC}/3190`, label: "export (EU)" },
  { celex: "32026R2108", c: `${EUROVOC}/9999` }, // a descriptor with no English label
]);

describe("reading classifications", () => {
  it("groups directory codes and descriptors by act", async () => {
    const { fetcher } = cellar({ directory: customs, eurovoc: customsDescriptors });

    const result = await fetchEuClassifications({ since: "2026-09-01", fetcher });

    // Hierarchical order: 02.10.10 comes before 02.20, as the Directory itself lists them.
    expect(result.get("32026R2108")?.directory).toEqual([
      { code: "021010", label: "Common customs territory" },
      { code: "0220", label: "Basic customs instruments" },
    ]);
    expect(result.get("32026R2108")?.eurovoc.map((d) => d.id).sort()).toEqual(["3156", "3190", "9999"]);
  });

  it("keeps a code once however many times the join repeated it, in code order", async () => {
    const { fetcher } = cellar({ directory: customs });
    const directory = (await fetchEuClassifications({ since: "2026-09-01", fetcher })).get("32026R2108")?.directory;
    expect(directory?.map((entry) => entry.code)).toEqual(["021010", "0220"]);
  });

  it("reports a missing label as null rather than inventing one", async () => {
    const { fetcher } = cellar({ eurovoc: customsDescriptors });
    const unlabelled = (await fetchEuClassifications({ since: "2026-09-01", fetcher })).get("32026R2108")?.eurovoc.find((d) => d.id === "9999");
    expect(unlabelled).toEqual({ id: "9999", label: null });
  });

  it("asks for regulations and directives published since the given date, in two small queries", async () => {
    // Joined into one, every act multiplies by (codes x descriptors) rows, which is the shape of
    // query CELLAR times out on.
    const { fetcher, queries } = cellar({});
    await fetchEuClassifications({ since: "2026-09-01", fetcher });

    expect(queries).toHaveLength(2);
    expect(queries.filter((q) => q.includes("directory-code"))).toHaveLength(1);
    expect(queries.filter((q) => q.includes("eurovoc"))).toHaveLength(1);
    for (const query of queries) {
      expect(query).toContain("resource-type/REG");
      expect(query).toContain("resource-type/DIR");
      expect(query).toContain('>= "2026-09-01"^^xsd:date');
    }
  });

  it("uses the property names that were verified against the live register", async () => {
    const { fetcher, queries } = cellar({});
    await fetchEuClassifications({ since: "2026-09-01", fetcher });
    expect(queries.join("\n")).toContain("cdm:resource_legal_is_about_concept_directory-code");
    expect(queries.join("\n")).toContain("cdm:work_is_about_concept_eurovoc");
  });

  it("extracts the id from a concept URI", () => {
    expect(conceptId(`${DIR}/133014`)).toBe("133014");
    expect(conceptId(`${EUROVOC}/2836`)).toBe("2836");
  });
});

describe("when the register cannot answer", () => {
  it("fails on a bad status instead of returning an empty map", async () => {
    // An empty map would ingest every act as "unknown" and report success, quietly putting the
    // queue's noise back. Failing is louder, and the scheduled run retries it.
    const fetcher: Fetcher = async () => ({ ok: false, status: 503, text: async () => "" });
    await expect(fetchEuClassifications({ since: "2026-09-01", fetcher })).rejects.toThrow(/classification returned 503/);
  });

  it("fails on a payload it does not understand", async () => {
    const fetcher: Fetcher = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ results: {} }) });
    await expect(fetchEuClassifications({ since: "2026-09-01", fetcher })).rejects.toBeInstanceOf(EurLexError);
  });

  it("wraps a network failure", async () => {
    const fetcher: Fetcher = async () => {
      throw new Error("ETIMEDOUT");
    };
    await expect(fetchEuClassifications({ since: "2026-09-01", fetcher })).rejects.toThrow(/classification request failed: ETIMEDOUT/);
  });
});

describe("attaching a classification to an act", () => {
  const act: RegulatoryDocument = {
    documentNumber: "32026R2108",
    title: "Regulation (EU) 2026/2108",
    abstract: null,
    url: "https://eur-lex.europa.eu/x",
    publishedOn: "2026-09-16",
    effectiveOn: "2026-09-20",
    agencies: ["European Union"],
    citations: [],
    raw: {},
  };

  it("adds directory codes and descriptors as marked citations", () => {
    const attached = withClassification(act, {
      directory: [{ code: "0220", label: "Basic customs instruments" }],
      eurovoc: [{ id: "3156", label: "customs regulations" }],
    });

    expect(attached.citations).toEqual([
      { title: EU_DIRECTORY, part: "0220", chapter: "Basic customs instruments" },
      { title: EU_EUROVOC, part: "3156", chapter: "customs regulations" },
    ]);
  });

  it("marks an unclassified act as an EU act with no code, so it triages as unknown in EU terms", () => {
    // Without the marker its citations would be empty and it would be explained as a US rule that
    // cites no CFR part, which is wrong for an EU act and confusing to read in the queue.
    const marked = withClassification(act, undefined);

    expect(marked.citations).toEqual([{ title: EU_DIRECTORY, part: null, chapter: null }]);
    expect(act.citations).toEqual([]); // the original is not mutated
  });
});

describe("the adapter the scheduler uses", () => {
  const source = { apiBase: "https://publications.europa.eu/webapi/rdf/sparql" } as RegulatorySource;
  const acts = body([
    { celex: "32026R2108", date: "2026-09-16", eif: "2026-09-20", title: "Regulation (EU) 2026/2108 on customs" },
    { celex: "32026R2999", date: "2026-09-17", eif: "2026-09-21", title: "Regulation (EU) 2026/2999 with no classification yet" },
  ]);

  it("joins each act to what it is about, by CELEX", async () => {
    const { fetcher } = cellar({ acts, directory: customs, eurovoc: customsDescriptors });

    const documents = await createEuAdapter({ fetcher }).fetch(source, "2026-09-01");

    const classified = documents.find((d) => d.documentNumber === "32026R2108");
    expect(classified?.citations.filter((c) => c.title === EU_DIRECTORY).map((c) => c.part)).toEqual(["021010", "0220"]);
  });

  it("keeps an act the register has not classified, marked as having no code rather than dropped", async () => {
    const { fetcher } = cellar({ acts, directory: customs });

    const documents = await createEuAdapter({ fetcher }).fetch(source, "2026-09-01");

    expect(documents.map((d) => d.documentNumber)).toEqual(["32026R2108", "32026R2999"]);
    expect(documents.find((d) => d.documentNumber === "32026R2999")?.citations).toEqual([
      { title: EU_DIRECTORY, part: null, chapter: null },
    ]);
  });
});
