/**
 * The CFR table that lets some rules promote themselves.
 *
 * Every entry here is a claim that a part's subject matter is fixed enough that no judgement is
 * being skipped. These tests guard the two ways that claim goes wrong: a part mapping to trades it
 * does not imply, and the table quietly growing broad enough that `certain` stops meaning certain.
 */
import { describe, expect, it } from "vitest";
import { describeTradeMap, mapCitationsToTrades, TRADE_MAP_VERSION } from "@/lib/regulatory/trade-map";
import { TRADE_CATEGORIES } from "@/lib/pipeline/normalizer";

const cite = (title: number | string, part: number | string | null) => ({
  title: String(title),
  part: part === null ? null : String(part),
});

describe("mapping a citation to trades", () => {
  it("maps lead-based paint to the trades that disturb it", () => {
    const mapped = mapCitationsToTrades([cite(40, 745)]);
    expect(mapped).toMatchObject({ trades: ["drywall_insulation", "painting"], confidence: "certain" });
    expect(mapped?.rationale).toContain("Lead-based paint");
  });

  it("maps a state programme approved in lieu of the federal one", () => {
    // 40 CFR 282 is how a state's underground storage tank programme is codified, and it is the
    // real case this automation was first exercised on.
    expect(mapCitationsToTrades([cite(40, 282)])?.trades).toEqual([
      "environmental_remediation",
      "site_preparation",
    ]);
  });

  it("says nothing about a part it does not cover", () => {
    expect(mapCitationsToTrades([cite(40, 180)])).toBeNull();
    expect(mapCitationsToTrades([cite(50, 679)])).toBeNull();
    expect(mapCitationsToTrades([])).toBeNull();
  });

  it("ignores a citation whose numbers are not numbers", () => {
    expect(mapCitationsToTrades([{ title: "Subtitle B", part: null }])).toBeNull();
    expect(mapCitationsToTrades([cite(40, null)])).toBeNull();
  });

  describe("confidence", () => {
    it("is the weakest of the matches, not the strongest", () => {
      // A rule is only as promotable as its least certain claim.
      const mapped = mapCitationsToTrades([cite(40, 745), cite(2, 184)]);
      expect(mapped?.confidence).toBe("likely");
    });

    it("stays certain when every match is", () => {
      expect(mapCitationsToTrades([cite(40, 745), cite(29, 1926)])?.confidence).toBe("certain");
    });
  });

  it("merges and de-duplicates trades across citations", () => {
    const mapped = mapCitationsToTrades([cite(49, 192), cite(49, 195)]);
    expect(mapped?.trades).toEqual(["plumbing", "welding"]);
    // The rationale names each distinct part once, as evidence a reviewer can check.
    expect(mapped?.rationale.match(/49 CFR/g)).toHaveLength(2);
  });
});

describe("the table as a whole", () => {
  it("only names trades the vocabulary actually has", () => {
    // A slug that does not exist would be refused by upsertPolicy at promotion time — after the
    // candidate had been judged promotable, which is the wrong moment to find out.
    for (const row of describeTradeMap()) {
      for (const slug of row.trades.split(", ")) {
        expect(Object.keys(TRADE_CATEGORIES)).toContain(slug);
      }
    }
  });

  it("gives every entry a subject a reviewer can check against the CFR", () => {
    for (const row of describeTradeMap()) {
      expect(row.subject.length).toBeGreaterThan(20);
    }
  });

  it("is versioned, because changing it changes what reaches suppliers unattended", () => {
    expect(TRADE_MAP_VERSION).toMatch(/^cfr-trade-map\/v\d+$/);
  });

  it("keeps the certain set narrow", () => {
    // Not a style rule. Every `certain` entry is a promise that the part is about one thing, and a
    // table that grows past a couple of dozen of those has almost certainly stopped meaning it.
    const certain = describeTradeMap().filter((row) => row.confidence === "certain");
    expect(certain.length).toBeLessThanOrEqual(24);
  });
});
