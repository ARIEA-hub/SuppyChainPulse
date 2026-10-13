import { describe, expect, it } from "vitest";
import {
  canonicalEmbeddingText,
  canonicalizeTradeList,
  normalizeTradeText,
  TRADE_CATEGORIES,
} from "@/lib/pipeline/normalizer";

describe("normalizeTradeText — colloquial terms to canonical tags", () => {
  it.each([
    ["sparky", "electrical", "238210"],
    ["Need 3 sparkies on site Monday", "electrical", "238210"],
    ["Sparkys", "electrical", "238210"],
    ["dirt work", "site_preparation", "238910"],
    ["DIRT-WORK", "site_preparation", "238910"],
    ["HVAC replacement", "hvac", "238220"],
    ["tin knockers", "hvac", "238220"],
    ["linemen for the 138kV tie", "power_line", "237130"],
    ["asbestos abatement", "environmental_remediation", "562910"],
    ["ironworkers", "structural_steel", "238120"],
    ["Liquid Submersion Cooling", "liquid_cooling", "238220"],
  ])("%s -> %s (NAICS %s)", (text, slug, naics) => {
    const result = normalizeTradeText(text);

    expect(result.categories).toEqual([slug]);
    expect(result.naics).toEqual([naics]);
  });

  it("maps 'sparky' to the electrical sub-sector before anything is vectorised", () => {
    const result = normalizeTradeText("sparky");

    expect(result.categories).toEqual(["electrical"]);
    expect(result.naics).toEqual(["238210"]);
    expect(canonicalEmbeddingText(result.categories)).toBe("Trade category: Electrical. NAICS 238210.");
  });

  it("extracts several trades from one realistic permit note, sorted and de-duplicated", () => {
    const result = normalizeTradeText(
      "Substation pad: need sparkies + dirt work, then HVAC replacement on the control house. More sparkies later.",
    );

    expect(result.categories).toEqual(["electrical", "high_voltage_electrical", "hvac", "site_preparation"]);
    expect(result.naics).toEqual(["238210", "238220", "238910"]);
  });

  it("lets the longest phrase claim its span", () => {
    const result = normalizeTradeText("hvac replacement");

    expect(result.matches).toHaveLength(1);
    expect(result.matches[0].term.trim()).toBe("hvac replacement");
  });

  it("does not fire inside longer words", () => {
    expect(normalizeTradeText("masonry").categories).toEqual(["masonry"]);
    expect(normalizeTradeText("sheetrock").ambiguous).toEqual([]);
    expect(normalizeTradeText("hvacuum, electricalish, cncentric").categories).toEqual([]);
    expect(normalizeTradeText("rewiring the east wing").categories).toEqual(["electrical"]);
  });

  it("reports ambiguous slang instead of guessing", () => {
    const result = normalizeTradeText("mud crew needed");

    expect(result.categories).toEqual([]);
    expect(result.ambiguous).toEqual([{ term: "mud", candidates: ["concrete", "drywall_insulation"] }]);
  });

  it("resolves an ambiguous word when a longer unambiguous phrase contains it", () => {
    const result = normalizeTradeText("mechanical contractor");

    expect(result.categories).toEqual(["hvac"]);
    expect(result.ambiguous).toEqual([]);
  });

  it("returns nothing for text with no trade in it", () => {
    expect(normalizeTradeText("Quarterly board meeting minutes")).toEqual({
      categories: [],
      naics: [],
      matches: [],
      ambiguous: [],
      unrecognized: [],
    });
  });
});

describe("normalizeTradeText: trade phrases outside the vocabulary are reported, never dropped", () => {
  const terms = (text: string) => normalizeTradeText(text).unrecognized.map((u) => u.term);

  it("reports a known trade the vocabulary lacks, with its NAICS code, alongside the trades it does know", () => {
    const result = normalizeTradeText("Need sparkies and chippies for the fit-out");

    expect(result.categories).toEqual(["electrical"]);
    expect(result.unrecognized).toEqual([
      { term: "chippies", reason: "outside_vocabulary", trade: "Carpentry and framing", naics: "238130 / 238350" },
    ]);
  });

  it("reports trade-shaped phrases nobody listed", () => {
    expect(terms("Electrical contractor plus elevator installers and a paving contractor")).toEqual([
      "elevator installers",
      "paving",
    ]);
    expect(terms("Need hydroseeding crews and tower erectors")).toEqual(["hydroseeding crews", "tower erectors"]);
  });

  it.each([
    "GC needs sparkies and dirt work for substation pad; HVAC replacement on control house after.",
    "A licensed general contractor will be selected; two crews of electricians.",
    "Prime contractor: TBD. Subcontractors must be bonded. Electrical work only.",
    "Grid operator requires switchgear upgrades by a qualified contractor.",
    "HVAC technicians and a roofing crew; welders on nights.",
  ])("stays quiet when every trade phrase is known or not a trade: %s", (text) => {
    expect(terms(text)).toEqual([]);
  });

  it("does not read a phrase across punctuation", () => {
    expect(terms("Pour the slab, contractor to confirm")).toEqual([]);
    expect(normalizeTradeText("dirt, work").categories).toEqual([]);
  });

  it("leaves a phrase with an ambiguous qualifier to the ambiguity report, not both", () => {
    const result = normalizeTradeText("Welders plus a mud crew");

    expect(result.ambiguous.map((a) => a.term)).toEqual(["mud"]);
    expect(result.unrecognized).toEqual([]);
  });
});

describe("canonicalizeTradeList", () => {
  it("passes canonical slugs through and maps free text", () => {
    expect(canonicalizeTradeList(["liquid_cooling", "sparkies", "Dirt Work"])).toEqual({
      categories: ["electrical", "liquid_cooling", "site_preparation"],
      unknown: [],
    });
  });

  it("treats a value that maps only partly as unknown, so half of it is not lost", () => {
    expect(canonicalizeTradeList(["electrical and glazing", "hvac"])).toEqual({
      categories: ["electrical", "hvac"],
      unknown: ["electrical and glazing"],
    });
  });

  it("reports values the vocabulary does not know, so callers can refuse them", () => {
    expect(canonicalizeTradeList(["general_plumbing", "underwater basket weaving"]).unknown).toEqual([
      "underwater basket weaving",
    ]);
  });
});

describe("vocabulary integrity", () => {
  it("uses six-digit NAICS codes everywhere (the DB CHECK constraint enforces the same)", () => {
    for (const entry of Object.values(TRADE_CATEGORIES)) expect(entry.naics).toMatch(/^\d{6}$/);
  });

  it("produces identical canonical text for the same category set in any order", () => {
    expect(canonicalEmbeddingText(["hvac", "electrical"])).toBe(canonicalEmbeddingText(["electrical", "hvac", "hvac"]));
  });
});
