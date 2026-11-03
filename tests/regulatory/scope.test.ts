/**
 * CFR triage.
 *
 * The cost of a wrong `out_of_scope` is a rule suppliers needed to hear about and did not; the cost
 * of a wrong `unknown` is a reviewer's glance. The asymmetry is the whole design, and these tests
 * exist to keep anyone from "improving" the map by making it decisive.
 */
import { describe, expect, it } from "vitest";
import { US_STATES } from "@/lib/geo/us-states";
import { classifyScope, detectStateScope, findNamedStates } from "@/lib/regulatory/scope";

const cite = (title: number | string, part: number | string | null = null) => ({
  title: String(title),
  part: part === null ? null : String(part),
});

describe("classifying a rule by what it amends", () => {
  it("puts EPA environmental rules in scope", () => {
    const verdict = classifyScope([cite(40, 257)]);
    expect(verdict.scope).toBe("in_scope");
    expect(verdict.reason).toContain("40 CFR 257");
  });

  it("puts fisheries and airspace out of scope", () => {
    expect(classifyScope([cite(50, 679)]).scope).toBe("out_of_scope");
    expect(classifyScope([cite(14, 71)]).scope).toBe("out_of_scope");
    expect(classifyScope([cite(47, 64)]).scope).toBe("out_of_scope");
  });

  it("keeps a document with no citation, rather than dropping it", () => {
    // `unknown` must never behave like `out_of_scope`: silently discarding uncited rules would be
    // discarding records while reporting success.
    const verdict = classifyScope([]);
    expect(verdict.scope).toBe("unknown");
    expect(verdict.reason).toMatch(/says nothing either way/);
  });

  it("calls a title it has never heard of unknown, not irrelevant", () => {
    expect(classifyScope([cite(16, 1)]).scope).toBe("unknown");
  });

  describe("part ranges, because a title alone is too coarse", () => {
    it("separates Corps construction permits from Coast Guard safety zones", () => {
      // The first real poll classified four Coast Guard safety zones as in scope on the strength of
      // the title "Navigable Waters" alone. 320-332 builds things; 165 closes a stretch of water.
      expect(classifyScope([cite(33, 325)]).scope).toBe("in_scope");
      expect(classifyScope([cite(33, 165)]).scope).toBe("unknown");
    });

    it("separates PHMSA pipeline safety from the rest of transportation", () => {
      expect(classifyScope([cite(49, 192)]).scope).toBe("in_scope");
      expect(classifyScope([cite(49, 571)]).scope).toBe("unknown");
    });

    it("takes DOE appliance efficiency but not the rest of the energy title", () => {
      expect(classifyScope([cite(10, 430)]).scope).toBe("in_scope");
      expect(classifyScope([cite(10, 50)]).scope).toBe("unknown");
    });

    it("takes OSHA but not every labor regulation", () => {
      expect(classifyScope([cite(29, 1926)]).scope).toBe("in_scope");
      expect(classifyScope([cite(29, 4)]).scope).toBe("unknown");
    });

    it("treats a ranged title with no part as unknown rather than guessing", () => {
      expect(classifyScope([cite(33, null)]).scope).toBe("unknown");
    });
  });

  describe("several citations", () => {
    it("is in scope if any citation is, because the rule still touches that law", () => {
      expect(classifyScope([cite(50, 679), cite(40, 60)]).scope).toBe("in_scope");
    });

    it("is out of scope only when every citation is positively out", () => {
      expect(classifyScope([cite(50, 679), cite(14, 71)]).scope).toBe("out_of_scope");
      // One listed as out, one unlisted: not enough to dismiss the document.
      expect(classifyScope([cite(50, 679), cite(16, 1)]).scope).toBe("unknown");
    });

    it("survives a citation whose title is not a number", () => {
      expect(classifyScope([{ title: "Subtitle B", part: null }]).scope).toBe("unknown");
    });
  });
});

describe("spotting a rule that names a state", () => {
  const codes = (title: string): string[] => findNamedStates(title).map((state) => state.jurisdictionCode);

  it("reads the state out of a programme-approval title", () => {
    // Real titles from the live register, all published federally and all binding one state.
    expect(codes("Nevada: Codification of Approved Underground Storage Tank Program")).toEqual(["US-NV"]);
    expect(codes("Wyoming Regulatory Program")).toEqual(["US-WY"]);
    expect(codes("Virginia: Approval of State Coal Combustion Residuals Permit Program")).toEqual(["US-VA"]);
  });

  it("names a state whether or not a boundary is loaded for it", () => {
    // This test replaces one that asserted the opposite — that Montana returned null because it had
    // no boundary — and that assertion *was* the bug. Naming a place needs only a name; scoping a
    // rule to it needs geometry. Conflating the two let a title naming Montana answer "no state",
    // pass the guard, and auto-promote at US-FEDERAL to every contractor in the country.
    expect(codes("Montana: Approval of Something")).toEqual(["US-MT"]);
    expect(codes("Approval of Air Quality Implementation Plans; Montana; Regional Haze")).toEqual(["US-MT"]);
  });

  describe("every state, district and territory the system knows", () => {
    it("is fifty-six places with unique codes", () => {
      expect(US_STATES).toHaveLength(56);
      expect(new Set(US_STATES.map((s) => s.usps)).size).toBe(56);
      expect(new Set(US_STATES.map((s) => s.fips)).size).toBe(56);
      expect(US_STATES.filter((s) => s.kind === "state")).toHaveLength(50);
      expect(US_STATES.filter((s) => s.kind === "territory")).toHaveLength(5);
      expect(US_STATES.filter((s) => s.kind === "district")).toHaveLength(1);
    });

    it.each(US_STATES.map((state) => [state.name, state.usps] as const))("recognises %s as US-%s and nothing else", (name, usps) => {
      // Alone, so a shorter name inside a longer one (Virginia in West Virginia) cannot leak a
      // second hit and be mistaken for a correct single match.
      expect(codes(`${name}: Approval of Something`)).toEqual([`US-${usps}`]);
    });
  });

  describe("multi-word names", () => {
    it.each([
      ["New York", "US-NY"],
      ["New Hampshire", "US-NH"],
      ["New Jersey", "US-NJ"],
      ["New Mexico", "US-NM"],
      ["North Carolina", "US-NC"],
      ["North Dakota", "US-ND"],
      ["South Carolina", "US-SC"],
      ["South Dakota", "US-SD"],
      ["Rhode Island", "US-RI"],
      ["West Virginia", "US-WV"],
      ["District of Columbia", "US-DC"],
      ["Puerto Rico", "US-PR"],
      ["American Samoa", "US-AS"],
      ["Northern Mariana Islands", "US-MP"],
    ])("%s is one place, %s", (name, code) => {
      expect(codes(`${name} Regulatory Program`)).toEqual([code]);
    });

    it("accepts the other spellings a title uses", () => {
      expect(codes("Commonwealth of the Northern Mariana Islands: Something")).toEqual(["US-MP"]);
      expect(codes("U.S. Virgin Islands Solid Waste Rule")).toEqual(["US-VI"]);
      expect(codes("US Virgin Islands Solid Waste Rule")).toEqual(["US-VI"]);
      expect(codes("Virgin Islands Solid Waste Rule")).toEqual(["US-VI"]);
    });
  });

  describe("West Virginia is never Virginia", () => {
    it("reads West Virginia as West Virginia alone", () => {
      // Different state, different boundary. Matching it to Virginia would scope a rule to the
      // wrong place, which is the precise failure this guard exists to prevent.
      expect(codes("West Virginia: Something Else")).toEqual(["US-WV"]);
      expect(codes("West Virginia Regulatory Program")).toEqual(["US-WV"]);
      expect(codes("WEST VIRGINIA: SOMETHING ELSE")).toEqual(["US-WV"]);
    });

    it("still finds Virginia when a title names both", () => {
      expect(codes("Interstate Compact Between Virginia and West Virginia")).toEqual(["US-VA", "US-WV"]);
    });
  });

  describe("a rule naming two states", () => {
    it("returns both, in the order the title names them", () => {
      expect(codes("Interstate Compact Between Nevada and Utah")).toEqual(["US-NV", "US-UT"]);
      expect(codes("Interstate Compact Between Utah and Nevada")).toEqual(["US-UT", "US-NV"]);
    });

    it("returns each state once however often it is named", () => {
      expect(codes("Nevada: Nevada Revised Program for Nevada")).toEqual(["US-NV"]);
    });

    it("handles three or more", () => {
      expect(codes("Indiana, West Virginia and Virginia Water Quality Standards")).toEqual([
        "US-IN",
        "US-WV",
        "US-VA",
      ]);
    });
  });

  describe("where in the title and how it is written", () => {
    it("finds a state anywhere, not only at the start", () => {
      expect(codes("Air Plan Approval; New Mexico; Regional Haze")).toEqual(["US-NM"]);
    });

    it("is not case-sensitive for names, because titles arrive in both cases", () => {
      expect(codes("SOUTH DAKOTA: CODIFICATION")).toEqual(["US-SD"]);
      expect(codes("south dakota: codification")).toEqual(["US-SD"]);
    });

    it("reads Washington State and Washington, DC as different places", () => {
      expect(codes("Washington: Water Quality Standards")).toEqual(["US-WA"]);
      expect(codes("Washington, DC Air Plan")).toEqual(["US-DC"]);
      expect(codes("Washington, D.C. Air Plan")).toEqual(["US-DC"]);
    });

    it("matches a possessive but not a longer word", () => {
      expect(codes("Virginia's Permit Program")).toEqual(["US-VA"]);
      expect(codes("Washingtonian Magazine Rules")).toEqual([]);
    });

    it("reads a postal code only in the comma-and-terminator form", () => {
      expect(codes("Safety Zone; Brownsville Ship Channel, Brownsville, TX")).toEqual(["US-TX"]);
      expect(codes("Bridge Operation; Cape Fear River, Wilmington, NC;")).toEqual(["US-NC"]);
      // Ordinary words that happen to be postal codes must not match.
      expect(codes("Should We Revise This, OR That")).toEqual([]);
      expect(codes("Rules In Effect For ME")).toEqual([]);
      expect(codes("tx and ca in lowercase")).toEqual([]);
    });
  });

  it("says nothing about a title that names no state", () => {
    expect(codes("Revision of National Environmental Policy Act Implementing Procedures")).toEqual([]);
    expect(codes("Airworthiness Directives; MD Helicopters")).toEqual([]);
    expect(codes("")).toEqual([]);
  });

  it("returns the text that matched, as written", () => {
    expect(findNamedStates("SOUTH DAKOTA: CODIFICATION")[0].matched).toBe("SOUTH DAKOTA");
  });
});

describe("detectStateScope, the entry point auto-promotion keys on", () => {
  it("is null only when no state is named", () => {
    expect(detectStateScope("Revision of National Environmental Policy Act Implementing Procedures")).toBeNull();
  });

  it("is non-null for any state at all, boundary or not", () => {
    // The safety property: whether a place is *named* decides whether automation is withheld.
    for (const state of US_STATES) {
      expect(detectStateScope(`${state.name}: Approval of Something`)).not.toBeNull();
    }
  });

  it("keeps the single-state shape the caller already reads", () => {
    expect(detectStateScope("Montana: Approval of Something")).toEqual({ state: "Montana", jurisdictionCode: "US-MT" });
  });

  it("does not offer a single jurisdiction for a rule naming two", () => {
    const scope = detectStateScope("Interstate Compact Between Nevada and Utah");
    expect(scope?.state).toContain("Nevada");
    expect(scope?.state).toContain("Utah");
    // A rule binding Nevada and Utah must not be scoped to Nevada because it was found first, so
    // the value can never be mistaken for a real --jurisdiction argument.
    expect(scope?.jurisdictionCode).not.toMatch(/^US-[A-Z]{2}$/);
  });
});
