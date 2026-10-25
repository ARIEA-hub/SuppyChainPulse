/**
 * EUR-Lex over CELLAR.
 *
 * The sentinel-date test is the one that matters. CELLAR returned `1001-01-01` as an entry-into-
 * force date on a real 2026 regulation, alongside three genuine ones. Taking "the earliest" without
 * filtering would have written the year 1001 into an enforcement date that an intimation quotes to
 * a supplier.
 */
import { describe, expect, it } from "vitest";
import { EurLexError, eurLexUrl, fetchEuActs, isCorrigendum, isRealDate, type Fetcher } from "@/lib/regulatory/eurlex";

const binding = (value: string) => ({ value });

/** Shaped exactly as CELLAR answered on 2026-10-26. */
function sparqlRows(rows: Array<Record<string, string>>): string {
  return JSON.stringify({
    head: { vars: ["celex", "date", "eif", "title"] },
    results: {
      bindings: rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, binding(v)]))),
    },
  });
}

const fetcherFor = (body: string): Fetcher => async () => ({ ok: true, status: 200, text: async () => body });

const ACT = {
  celex: "32026R2202",
  date: "2026-09-16",
  title: "Regulation (EU) 2026/2202 of the European Parliament and of the Council",
};

describe("reading EU acts", () => {
  it("folds the rows a work is multiplied into by its dates", async () => {
    const body = sparqlRows([
      { ...ACT, eif: "2026-10-22" },
      { ...ACT, eif: "2027-10-23" },
    ]);

    const [act] = await fetchEuActs({ since: "2026-09-01", fetcher: fetcherFor(body) });

    expect(act.documentNumber).toBe("32026R2202");
    // Staged application is a fact about the rule, not noise to flatten away.
    expect(act.entryIntoForceDates).toEqual(["2026-10-22", "2027-10-23"]);
    expect(act.effectiveOn).toBe("2026-10-22");
  });

  it("discards CELLAR's sentinel date instead of treating it as the earliest", async () => {
    const body = sparqlRows([
      { ...ACT, celex: "32026R2108", eif: "1001-01-01" },
      { ...ACT, celex: "32026R2108", eif: "2026-09-20" },
      { ...ACT, celex: "32026R2108", eif: "2028-07-01" },
    ]);

    const [act] = await fetchEuActs({ since: "2026-09-01", fetcher: fetcherFor(body) });

    expect(act.entryIntoForceDates).toEqual(["2026-09-20", "2028-07-01"]);
    expect(act.effectiveOn).toBe("2026-09-20");
  });

  it("leaves an act with only a sentinel date with no effective date at all", async () => {
    const body = sparqlRows([{ ...ACT, eif: "9999-12-31" }]);
    const [act] = await fetchEuActs({ since: "2026-09-01", fetcher: fetcherFor(body) });
    expect(act.effectiveOn).toBeNull();
    expect(act.entryIntoForceDates).toEqual([]);
  });

  it("drops corrigenda, which correct a typo rather than create an obligation", async () => {
    const body = sparqlRows([
      { ...ACT, celex: "32024R1834R(04)", eif: "2026-09-04" },
      { ...ACT, eif: "2026-10-22" },
    ]);

    const acts = await fetchEuActs({ since: "2026-09-01", fetcher: fetcherFor(body) });
    expect(acts.map((a) => a.documentNumber)).toEqual(["32026R2202"]);
  });

  it("links to the EUR-Lex page a person would open", async () => {
    const [act] = await fetchEuActs({ since: "2026-09-01", fetcher: fetcherFor(sparqlRows([ACT])) });
    expect(act.url).toBe("https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:32026R2202");
  });

  it("carries no CFR citations, so the US triage map cannot speak about it", async () => {
    const [act] = await fetchEuActs({ since: "2026-09-01", fetcher: fetcherFor(sparqlRows([ACT])) });
    expect(act.citations).toEqual([]);
  });

  it("reports a payload it does not understand rather than ingesting nothing", async () => {
    const fetcher: Fetcher = async () => ({ ok: true, status: 200, text: async () => "{\"results\":{}}" });
    await expect(fetchEuActs({ since: "2026-09-01", fetcher })).rejects.toBeInstanceOf(EurLexError);
  });

  it("reports a bad status", async () => {
    const fetcher: Fetcher = async () => ({ ok: false, status: 503, text: async () => "" });
    await expect(fetchEuActs({ since: "2026-09-01", fetcher })).rejects.toThrow(/CELLAR returned 503/);
  });
});

describe("helpers", () => {
  it("recognises a corrigendum by its CELEX suffix", () => {
    expect(isCorrigendum("32024R1834R(04)")).toBe(true);
    expect(isCorrigendum("32026R2202")).toBe(false);
  });

  it("accepts dates a modern rule could plausibly carry, and no others", () => {
    expect(isRealDate("2026-10-22")).toBe(true);
    expect(isRealDate("1995-01-01")).toBe(true);
    expect(isRealDate("1001-01-01")).toBe(false);
    expect(isRealDate("9999-12-31")).toBe(false);
  });

  it("builds the URL from the CELEX", () => {
    // encodeURIComponent leaves parentheses alone, and they are legal in a query, so a corrigendum
    // CELEX appears as written rather than percent-encoded.
    expect(eurLexUrl("32024R1834R(04)")).toBe(
      "https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:32024R1834R(04)",
    );
  });
});
