/**
 * CFR triage.
 *
 * The cost of a wrong `out_of_scope` is a rule suppliers needed to hear about and did not; the cost
 * of a wrong `unknown` is a reviewer's glance. The asymmetry is the whole design, and these tests
 * exist to keep anyone from "improving" the map by making it decisive.
 */
import { describe, expect, it } from "vitest";
import { classifyScope, detectStateScope } from "@/lib/regulatory/scope";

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

describe("spotting a rule that binds one state", () => {
  it("reads the state out of a programme-approval title", () => {
    // Real titles from the live register, all published federally and all binding one state.
    expect(detectStateScope("Nevada: Codification of Approved Underground Storage Tank Program")).toEqual({
      state: "nevada",
      jurisdictionCode: "US-NV",
    });
    expect(detectStateScope("Wyoming Regulatory Program")).toEqual({ state: "wyoming", jurisdictionCode: "US-WY" });
    expect(detectStateScope("Virginia: Approval of State Coal Combustion Residuals Permit Program")).toEqual({
      state: "virginia",
      jurisdictionCode: "US-VA",
    });
  });

  it("does not read West Virginia as Virginia", () => {
    // Different state, different boundary. Matching it to Virginia would scope a rule to the
    // wrong place, which is the precise failure this is meant to prevent.
    expect(detectStateScope("West Virginia: Something Else")).toBeNull();
  });

  it("says nothing about a title that names no state", () => {
    expect(detectStateScope("Revision of National Environmental Policy Act Implementing Procedures")).toBeNull();
    expect(detectStateScope("Airworthiness Directives; MD Helicopters")).toBeNull();
  });

  it("says nothing about a state with no boundary loaded", () => {
    // Naming it would send a promotion to upsertPolicy that is refused at the last step, after
    // the document had already been judged promotable.
    expect(detectStateScope("Montana: Approval of Something")).toBeNull();
  });
});
