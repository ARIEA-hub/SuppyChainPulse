/**
 * Triage of EU acts by directory code.
 *
 * Two kinds of test. The table is checked against a capture of the register's own scheme, so a
 * mistyped prefix fails here and not silently never-matching in production. And the verdicts are
 * checked against three real acts, with the codes CELLAR actually returned for them on 2026-11-05.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyEuDirectory,
  classifyScope,
  dottedDirectoryCode,
  EU_DIRECTORY,
  EU_DIRECTORY_PREFIXES,
  EU_EUROVOC,
  type EuCitation,
} from "@/lib/regulatory/scope";

interface Capture {
  capturedAt: string;
  source: string;
  codes: Record<string, string>;
}

const capture: Capture = JSON.parse(
  readFileSync(path.resolve(import.meta.dirname, "..", "fixtures", "eu-directory-codes.json"), "utf-8"),
);

const dir = (code: string, label: string | null = null): EuCitation => ({ title: EU_DIRECTORY, part: code, chapter: label });
const vocab = (id: string, label: string): EuCitation => ({ title: EU_EUROVOC, part: id, chapter: label });

describe("the table, against the register's own scheme", () => {
  it("was captured from the register, whole", () => {
    expect(Object.keys(capture.codes)).toHaveLength(475);
    expect(Object.keys(capture.codes).filter((code) => code.length === 2)).toHaveLength(20);
    expect(capture.source).toContain("publications.europa.eu");
  });

  it("uses only prefixes that are real codes", () => {
    // A prefix that is not a code in the register can never match anything.
    for (const prefix of EU_DIRECTORY_PREFIXES) {
      expect(capture.codes[prefix], `"${prefix}" is not a code in the Directory of EU legislation in force`).toBeDefined();
    }
  });

  it("lists no prefix twice", () => {
    expect(new Set(EU_DIRECTORY_PREFIXES).size).toBe(EU_DIRECTORY_PREFIXES.length);
  });

  it("describes what each prefix is, in the register's terms", () => {
    // The chapters, so the guide's claims about them can be checked rather than remembered.
    expect(capture.codes["03"]).toBe("Agriculture");
    expect(capture.codes["18"]).toBe("Common Foreign and Security Policy");
    expect(capture.codes["0740"]).toBe("Air transport");
    expect(capture.codes["133014"]).toBe("Foodstuffs");
    expect(capture.codes["052020"]).toBe("Working conditions");
  });
});

describe("real acts, as the register classified them", () => {
  // Regulation (EU) 2026/2108: customs.
  const customsAct = [
    dir("0220", "Basic customs instruments"),
    dir("021010", "Common customs territory"),
    vocab("3156", "customs regulations"),
    vocab("3190", "export (EU)"),
  ];
  // Regulation (EU) 2026/2289: food and plant health.
  const foodAct = [dir("133014", "Foodstuffs"), dir("035020", "Plant health"), vocab("2357", "pesticide")];
  // Regulation (EU) 2026/2202: air passengers' compensation.
  const airlineAct = [
    dir("152040", "Protection of economic interests"),
    dir("074020", "Market operation"),
    dir("07402030", "Prices and terms"),
    vocab("3125", "airline"),
  ];

  it("puts a customs act in scope, because duties and procedures set landed cost", () => {
    const verdict = classifyScope(customsAct);
    expect(verdict.scope).toBe("in_scope");
    expect(verdict.reason).toContain("02.20 Basic customs instruments");
    // Descriptors are shown for the reviewer...
    expect(verdict.reason).toContain("customs regulations");
  });

  it("puts a food and plant-health act out of scope, which is what thins the queue", () => {
    const verdict = classifyScope(foodAct);
    expect(verdict.scope).toBe("out_of_scope");
    expect(verdict.reason).toContain("13.30.14 Foodstuffs");
    expect(verdict.reason).toContain("03.50.20 Plant health");
  });

  it("leaves an air-passenger act undecided, because consumer protection is not a call this table makes", () => {
    const verdict = classifyScope(airlineAct);
    // Air transport is out, but 15.20.40 is not decided either way, so the act stays in the queue.
    expect(verdict.scope).toBe("unknown");
    expect(verdict.reason).toContain("15.20.40 Protection of economic interests");
  });
});

describe("how codes combine", () => {
  it("is in scope if any code is", () => {
    expect(classifyEuDirectory([dir("133014"), dir("151020")]).scope).toBe("in_scope");
  });

  it("is out of scope only when every code positively is", () => {
    expect(classifyEuDirectory([dir("035020"), dir("040010")]).scope).toBe("out_of_scope");
    // One undecided code is enough to keep an act in the queue.
    expect(classifyEuDirectory([dir("035020"), dir("152040")]).scope).toBe("unknown");
  });

  it("keeps an act with no directory code, rather than reading silence as irrelevance", () => {
    const verdict = classifyEuDirectory([]);
    expect(verdict.scope).toBe("unknown");
    expect(verdict.reason).toMatch(/No directory code/);
  });

  it("keeps an act whose code the table has never heard of", () => {
    expect(classifyEuDirectory([dir("999999")]).scope).toBe("unknown");
  });

  it("does not let descriptors decide anything", () => {
    // A descriptor that sounds relevant must not rescue an out-of-scope act, nor one that sounds
    // irrelevant sink an in-scope one: the verdict is the directory code's alone.
    expect(classifyEuDirectory([dir("035020"), vocab("1", "steel"), vocab("2", "construction")]).scope).toBe("out_of_scope");
    expect(classifyEuDirectory([dir("133018"), vocab("3", "fisheries")]).scope).toBe("in_scope");
    expect(classifyEuDirectory([vocab("1", "steel")]).scope).toBe("unknown");
  });
});

describe("longest prefix wins, which is how a section is carved from its chapter", () => {
  it("excludes statistics from the energy chapter", () => {
    expect(classifyEuDirectory([dir("1230")]).scope).toBe("in_scope");
    expect(classifyEuDirectory([dir("120720")]).scope).toBe("unknown");
  });

  it("separates the sectors under industrial policy", () => {
    expect(classifyEuDirectory([dir("132010", "Iron and steel industry")]).scope).toBe("in_scope");
    expect(classifyEuDirectory([dir("132040", "Textiles")]).scope).toBe("unknown");
  });

  it("says so when a catch-all section is what matched", () => {
    // 13.20.70 is where the defence-industry package was filed. It is in scope, but the reviewer
    // must not be told it matched "iron and steel".
    const verdict = classifyEuDirectory([dir("132070", "Other industrial sectors")]);
    expect(verdict.scope).toBe("in_scope");
    expect(verdict.reason).toContain("13.20.70 Other industrial sectors");
    expect(verdict.reason).toContain("a catch-all that includes the defence industry");
    expect(verdict.reason).not.toMatch(/iron and steel/);
  });

  it("splits approximation of laws by product, not by chapter", () => {
    expect(classifyEuDirectory([dir("133013", "Electrical material")]).scope).toBe("in_scope");
    expect(classifyEuDirectory([dir("133018", "Dangerous substances")]).scope).toBe("in_scope");
    expect(classifyEuDirectory([dir("133014", "Foodstuffs")]).scope).toBe("out_of_scope");
    expect(classifyEuDirectory([dir("133015", "Proprietary medicinal products")]).scope).toBe("out_of_scope");
    // Motor vehicles are neither: not decided, so kept.
    expect(classifyEuDirectory([dir("133010", "Motor vehicles")]).scope).toBe("unknown");
  });

  it("takes health and safety at work out of the rest of social policy", () => {
    expect(classifyEuDirectory([dir("052020", "Working conditions")]).scope).toBe("in_scope");
    expect(classifyEuDirectory([dir("052040", "Social security")]).scope).toBe("unknown");
  });

  it("keeps sanctions in the queue, because the screening engine exists for them", () => {
    expect(classifyEuDirectory([dir("182010")]).scope).toBe("unknown");
    expect(classifyEuDirectory([dir("1820")]).scope).not.toBe("out_of_scope");
  });
});

describe("the two systems do not interfere", () => {
  it("leaves CFR triage exactly as it was", () => {
    expect(classifyScope([{ title: "40", part: "282" }]).scope).toBe("in_scope");
    expect(classifyScope([{ title: "50", part: "679" }]).scope).toBe("out_of_scope");
    expect(classifyScope([]).scope).toBe("unknown");
  });

  it("sends a citation carrying an EU marker to the EU table", () => {
    expect(classifyScope([dir("035020")]).scope).toBe("out_of_scope");
  });
});

describe("how a code is written", () => {
  it("dots a code the way the Directory prints it", () => {
    expect(dottedDirectoryCode("133014")).toBe("13.30.14");
    expect(dottedDirectoryCode("0220")).toBe("02.20");
    expect(dottedDirectoryCode("07402030")).toBe("07.40.20.30");
    expect(dottedDirectoryCode("03")).toBe("03");
  });
});
