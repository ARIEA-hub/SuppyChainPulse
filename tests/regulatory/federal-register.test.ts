/**
 * Reading the Federal Register, with the network replaced by fixtures taken from the real API.
 *
 * The parsing matters more than it looks: `effective_on` is absent far more often than its name
 * suggests, and defaulting it to the publication date would put a wrong date into an intimation
 * that tells suppliers when a rule bites.
 */
import { describe, expect, it, vi } from "vitest";
import { fetchFinalRules, RegulatorySourceError, type Fetcher } from "@/lib/regulatory/federal-register";

/** Shaped exactly as the live API returned it on 2026-10-26. */
const DOCUMENT = {
  document_number: "2026-21622",
  title: "Virginia: Approval of State Coal Combustion Residuals Permit Program",
  abstract: "The Environmental Protection Agency is approving Virginia's CCR permit program.",
  html_url: "https://www.federalregister.gov/documents/2026/10/22/2026-21622/virginia",
  publication_date: "2026-10-22",
  effective_on: "2026-11-23",
  agencies: [{ raw_name: "ENVIRONMENTAL PROTECTION AGENCY", name: "Environmental Protection Agency", id: 145 }],
  cfr_references: [{ title: 40, part: 257, chapter: null, citation_url: null }],
  type: "Rule",
};

function fetcherFor(pages: unknown[]): { fetcher: Fetcher; urls: string[] } {
  const urls: string[] = [];
  let index = 0;
  const fetcher: Fetcher = async (url) => {
    urls.push(url);
    const body = pages[Math.min(index++, pages.length - 1)];
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return { fetcher, urls };
}

describe("fetching final rules", () => {
  it("maps a document to the fields the queue stores", async () => {
    const { fetcher } = fetcherFor([{ results: [DOCUMENT], next_page_url: null }]);

    const [document] = await fetchFinalRules({ since: "2026-10-20", fetcher });

    expect(document).toMatchObject({
      documentNumber: "2026-21622",
      publishedOn: "2026-10-22",
      effectiveOn: "2026-11-23",
      agencies: ["Environmental Protection Agency"],
      citations: [{ title: "40", part: "257", chapter: null }],
    });
    expect(document.url).toContain("federalregister.gov");
  });

  it("keeps a missing effective date as null rather than defaulting it", async () => {
    // A rule can be effective on publication, on a contingency, or in parts. An invented date here
    // becomes the date an intimation tells a supplier to prepare for.
    const { fetcher } = fetcherFor([
      { results: [{ ...DOCUMENT, effective_on: null }], next_page_url: null },
    ]);

    const [document] = await fetchFinalRules({ since: "2026-10-20", fetcher });
    expect(document.effectiveOn).toBeNull();
  });

  it("asks only for final rules, oldest first, from the given date", async () => {
    const { fetcher, urls } = fetcherFor([{ results: [], next_page_url: null }]);

    await fetchFinalRules({ since: "2026-10-20", fetcher });

    const query = new URL(urls[0]).searchParams;
    expect(query.get("conditions[type][]")).toBe("RULE");
    expect(query.get("conditions[publication_date][gte]")).toBe("2026-10-20");
    // Oldest first, so a run that dies halfway has advanced through a contiguous prefix rather
    // than leaving a hole the next `since` would skip.
    expect(query.get("order")).toBe("oldest");
  });

  it("drops anything that is not a final rule even if the filter did not", async () => {
    const { fetcher } = fetcherFor([
      { results: [DOCUMENT, { ...DOCUMENT, document_number: "x", type: "Proposed Rule" }], next_page_url: null },
    ]);

    const documents = await fetchFinalRules({ since: "2026-10-20", fetcher });
    expect(documents.map((d) => d.documentNumber)).toEqual(["2026-21622"]);
  });

  it("follows pages until the limit is reached", async () => {
    const page = (n: number, next: string | null) => ({
      results: [{ ...DOCUMENT, document_number: `doc-${n}` }],
      next_page_url: next,
    });
    const { fetcher } = fetcherFor([page(1, "https://next/2"), page(2, "https://next/3"), page(3, null)]);

    expect(await fetchFinalRules({ since: "2026-10-20", limit: 2, fetcher })).toHaveLength(2);
  });

  it("reports a bad status rather than returning nothing", async () => {
    const fetcher: Fetcher = async () => ({ ok: false, status: 500, text: async () => "" });
    await expect(fetchFinalRules({ since: "2026-10-20", fetcher })).rejects.toBeInstanceOf(RegulatorySourceError);
  });

  it("reports a payload it does not understand rather than silently ingesting nothing", async () => {
    // Silently dropping records while reporting success is a failure this codebase has had twice.
    const fetcher: Fetcher = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ results: [{ title: "no document number" }] }),
    });
    await expect(fetchFinalRules({ since: "2026-10-20", fetcher })).rejects.toThrow(/does not understand/);
  });

  it("wraps a network failure", async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error("ETIMEDOUT"));
    await expect(fetchFinalRules({ since: "2026-10-20", fetcher })).rejects.toThrow(/Federal Register request failed/);
  });
});
