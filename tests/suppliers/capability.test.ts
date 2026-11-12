/**
 * Supplier capability matching.
 *
 * The behaviour worth pinning is the distinction between "no" and "not as things stand": a machine
 * limit is a real refusal, a missing certification is a lead time, and an unstated attribute is a
 * phone call. Collapsing those three into "no match" is what makes a catalogue search useless in a
 * shortage.
 */
import { describe, expect, it } from "vitest";
import {
  assessCapability,
  buildIntimations,
  formatNeededBy,
  findSubstitution,
  rankSuppliers,
  type SupplierCapability,
} from "@/lib/suppliers/capability";
import type { Requirement } from "@/lib/products/compatibility";

const requirement: Requirement = {
  requirementId: "req-scrubber-pump",
  label: "Chloride-service circulation pump",
  attributes: [
    {
      key: "flow_rate",
      label: "Flow rate",
      comparator: "at_least",
      expected: { type: "number", value: 30, unit: "m3/h" },
      severity: "blocking",
    },
    {
      key: "body_length",
      label: "Body length",
      comparator: "at_least",
      expected: { type: "number", value: 1200, unit: "mm" },
      severity: "blocking",
    },
    {
      key: "wetted_material",
      label: "Wetted material",
      comparator: "one_of",
      expected: { type: "list", values: ["SS316"] },
      severity: "blocking",
    },
    {
      key: "certifications",
      label: "Certifications",
      comparator: "includes_all",
      expected: { type: "list", values: ["CE", "ISO 9001"] },
      severity: "blocking",
    },
  ],
};

const base: SupplierCapability = {
  supplierId: "s1",
  supplierName: "Baseline Engineering",
  trades: ["cnc_machining"],
  processes: ["cnc_3_axis", "welding_tig"],
  envelopes: {
    flow_rate: { kind: "range", min: 5, max: 2000, unit: "l/min" },
    body_length: { kind: "range", min: 100, max: 2000, unit: "mm" },
    wetted_material: { kind: "set", values: ["SS316", "SS316L"] },
    certifications: { kind: "set", values: ["CE", "ISO 9001", "ISO 14001"] },
  },
  certifications: ["CE", "ISO 9001"],
};

describe("material substitution", () => {
  it("allows an upgrade and refuses the downgrade", () => {
    // 316 has molybdenum; 304 does not. The direction is the whole point.
    expect(findSubstitution("SS304", "SS316")?.safeUpgrade).toBe(true);
    expect(findSubstitution("SS316", "SS304")?.safeUpgrade).toBe(false);
  });

  it("explains why, so an engineer can overrule it", () => {
    expect(findSubstitution("SS316", "SS304")?.note).toMatch(/pits in chlorides/);
  });

  it("normalises how a grade is written", () => {
    expect(findSubstitution("ss 304", "AISI 316")).not.toBeNull();
  });

  it("returns nothing for an unrelated pair", () => {
    expect(findSubstitution("SS316", "titanium")).toBeNull();
  });
});

describe("assessCapability", () => {
  it("passes a supplier already inside the envelope, converting units to see it", () => {
    // 30 m3/h is 500 L/min, inside their 5–2000 L/min envelope.
    const assessment = assessCapability({ requirement, capability: base });

    expect(assessment.verdict).toBe("direct");
    expect(assessment.leadTimeWeeks).toBe(0);
    expect(assessment.summary).toMatch(/can make this as specified today/);
  });

  it("calls a machine limit what it is, rather than a near miss", () => {
    const small: SupplierCapability = {
      ...base,
      supplierId: "s2",
      supplierName: "Small Machines",
      envelopes: { ...base.envelopes, body_length: { kind: "range", min: 100, max: 600, unit: "mm" } },
    };

    const assessment = assessCapability({ requirement, capability: small });

    expect(assessment.verdict).toBe("incapable");
    expect(assessment.blockingGaps[0].gapType).toBe("hard_limit");
    expect(assessment.blockingGaps[0].adaptation).toMatch(/machine limit, not a willingness problem/);
  });

  it("treats a small overshoot as fixturing rather than impossible", () => {
    // 1,200 mm against a stated 1,150 mm maximum: the sort of thing a different fixture solves.
    const marginal: SupplierCapability = {
      ...base,
      supplierId: "s3",
      supplierName: "Nearly Big Enough",
      envelopes: { ...base.envelopes, body_length: { kind: "range", min: 100, max: 1150, unit: "mm" } },
    };

    const assessment = assessCapability({ requirement, capability: marginal });

    expect(assessment.verdict).toBe("adaptable");
    expect(assessment.blockingGaps[0].adaptation).toMatch(/worth the call/);
  });

  it("offers a safe material upgrade as a minor change", () => {
    const only316L: SupplierCapability = {
      ...base,
      supplierId: "s4",
      supplierName: "Low Carbon Only",
      envelopes: { ...base.envelopes, wetted_material: { kind: "set", values: ["SS316L"] } },
    };

    const assessment = assessCapability({ requirement, capability: only316L });

    expect(assessment.verdict).toBe("adaptable");
    const gap = assessment.blockingGaps.find((entry) => entry.key === "wetted_material");
    expect(gap?.gapType).toBe("material_substitution");
    expect(gap?.effort).toBe("minor");
    expect(gap?.adaptation).toMatch(/lower carbon/i);
  });

  it("requires review for a downgrade rather than offering it freely", () => {
    const only304: SupplierCapability = {
      ...base,
      supplierId: "s5",
      supplierName: "Cheap Steel",
      envelopes: { ...base.envelopes, wetted_material: { kind: "set", values: ["SS304"] } },
    };

    const gap = assessCapability({ requirement, capability: only304 }).blockingGaps.find(
      (entry) => entry.key === "wetted_material",
    );

    expect(gap?.effort).toBe("qualification");
    expect(gap?.adaptation).toMatch(/needs engineering review first/);
  });

  it("treats a missing certification as the long lead time it is", () => {
    const uncertified: SupplierCapability = {
      ...base,
      supplierId: "s6",
      supplierName: "Capable But Unapproved",
      envelopes: { ...base.envelopes, certifications: { kind: "set", values: ["ISO 9001"] } },
    };

    const assessment = assessCapability({ requirement, capability: uncertified });

    expect(assessment.verdict).toBe("adaptable");
    const gap = assessment.blockingGaps.find((entry) => entry.key === "certifications");
    expect(gap?.gapType).toBe("certification_missing");
    // Certification dominates every other lead time and is routinely planned as paperwork.
    expect(assessment.leadTimeWeeks).toBe(16);
    expect(gap?.adaptation).toMatch(/longest one here/);
  });

  it("treats silence as a question, not a refusal", () => {
    const quiet: SupplierCapability = {
      ...base,
      supplierId: "s7",
      supplierName: "Says Little",
      envelopes: { flow_rate: base.envelopes.flow_rate },
    };

    const assessment = assessCapability({ requirement, capability: quiet });

    expect(assessment.verdict).toBe("indeterminate");
    expect(assessment.gaps.some((gap) => /never been asked/.test(gap.adaptation))).toBe(true);
  });

  it("routes a hard limit to integration when the supplier assembles", () => {
    const assembler: SupplierCapability = {
      ...base,
      supplierId: "s8",
      supplierName: "Systems Integrator",
      canIntegrate: true,
      envelopes: { ...base.envelopes, body_length: { kind: "range", min: 100, max: 400, unit: "mm" } },
    };

    const assessment = assessCapability({ requirement, capability: assembler });

    expect(assessment.verdict).toBe("integrable");
    expect(assessment.summary).toMatch(/assembles bought-in parts/);
  });

  it("flags capacity separately from capability", () => {
    const slow: SupplierCapability = { ...base, supplierId: "s9", supplierName: "Small Shop", monthlyCapacityUnits: 50 };

    const assessment = assessCapability({ requirement, capability: slow, quantity: 500, neededInWeeks: 4 });

    const gap = assessment.blockingGaps.find((entry) => entry.key === "capacity");
    expect(gap?.gapType).toBe("capacity_short");
    expect(gap?.adaptation).toMatch(/Split the order, extend the date, or add a second source/);
  });

  it("does not raise a capacity gap when they can keep up", () => {
    const fast: SupplierCapability = { ...base, supplierId: "s10", supplierName: "Big Shop", monthlyCapacityUnits: 5_000 };

    expect(
      assessCapability({ requirement, capability: fast, quantity: 500, neededInWeeks: 4 }).blockingGaps.some(
        (gap) => gap.key === "capacity",
      ),
    ).toBe(false);
  });
});

describe("rankSuppliers", () => {
  it("puts those who can ship soonest first, not those who fit best on paper", () => {
    const uncertified: SupplierCapability = {
      ...base,
      supplierId: "slow",
      supplierName: "Needs Certifying",
      envelopes: { ...base.envelopes, certifications: { kind: "set", values: ["ISO 9001"] } },
    };
    const substitute: SupplierCapability = {
      ...base,
      supplierId: "quick",
      supplierName: "Different Grade",
      envelopes: { ...base.envelopes, wetted_material: { kind: "set", values: ["SS316L"] } },
    };

    const ranked = rankSuppliers(requirement, [uncertified, substitute]);

    // Both adaptable; a one-week grade swap beats a sixteen-week audit.
    expect(ranked[0].supplierId).toBe("quick");
    expect(ranked[1].supplierId).toBe("slow");
  });

  it("orders direct, adaptable, integrable, indeterminate, incapable", () => {
    const incapable: SupplierCapability = {
      ...base,
      supplierId: "no",
      supplierName: "Too Small",
      envelopes: { ...base.envelopes, body_length: { kind: "range", min: 10, max: 200, unit: "mm" } },
    };
    const adaptable: SupplierCapability = {
      ...base,
      supplierId: "maybe",
      supplierName: "Grade Swap",
      envelopes: { ...base.envelopes, wetted_material: { kind: "set", values: ["SS316L"] } },
    };

    const ranked = rankSuppliers(requirement, [incapable, adaptable, base]);

    expect(ranked.map((entry) => entry.verdict)).toEqual(["direct", "adaptable", "incapable"]);
  });
});

describe("buildIntimations", () => {
  const assessments = rankSuppliers(requirement, [
    base,
    { ...base, supplierId: "s4", supplierName: "Low Carbon Only", envelopes: { ...base.envelopes, wetted_material: { kind: "set", values: ["SS316L"] } } },
    { ...base, supplierId: "no", supplierName: "Too Small", envelopes: { ...base.envelopes, body_length: { kind: "range", min: 10, max: 200, unit: "mm" } } },
  ]);

  it("does not write to suppliers who genuinely cannot make it", () => {
    const intimations = buildIntimations(assessments, { requirementLabel: requirement.label, quantity: 400 });

    expect(intimations.map((entry) => entry.supplierId)).not.toContain("no");
  });

  it("warns a direct supplier about volume rather than asking whether they can", () => {
    const direct = buildIntimations(assessments, { requirementLabel: requirement.label, quantity: 400 }).find(
      (entry) => entry.verdict === "direct",
    );

    expect(direct?.urgency).toBe("immediate");
    expect(direct?.message).toMatch(/capacity can be reserved rather than competed for/);
    expect(direct?.message).toContain("400 units");
  });

  it("tells an adaptable supplier exactly what to change and how long it takes", () => {
    const adaptable = buildIntimations(assessments, { requirementLabel: requirement.label, quantity: 400 }).find(
      (entry) => entry.verdict === "adaptable",
    );

    expect(adaptable?.message).toMatch(/What would need to change/);
    expect(adaptable?.message).toMatch(/Wetted material/);
    expect(adaptable?.message).toMatch(/weeks of work/);
  });

  it("says when a regulation is driving the demand, because that changes the market", () => {
    const intimations = buildIntimations(assessments, {
      requirementLabel: requirement.label,
      quantity: 400,
      regulatoryDriver: "EPA Section 111 taking effect on 30 June 2027",
    });

    expect(intimations[0].message).toMatch(/affect the whole market at once/);
    expect(intimations[0].message).toMatch(/EPA Section 111/);
  });

  describe("the deadline", () => {
    const ask = (extra: Record<string, unknown>) =>
      buildIntimations(assessments, { requirementLabel: requirement.label, quantity: 400, ...extra }).map((entry) => entry.message);

    it("quotes the date, not a count of weeks", () => {
      for (const message of ask({ neededBy: "2027-04-07", neededInWeeks: 23 })) {
        expect(message).toContain("400 units by 2027-04-07.");
        expect(message).not.toMatch(/within \d+ weeks?/);
      }
    });

    it("says nothing about a deadline when none is recorded, and never invents a date", () => {
      for (const message of ask({})) {
        expect(message).not.toMatch(/ by \d{4}-\d{2}-\d{2}/);
        expect(message).not.toMatch(/within \d+ weeks?/);
      }
      // A count of weeks alone is not enough to quote a date, so nothing is quoted.
      for (const message of ask({ neededInWeeks: 23 })) expect(message).not.toMatch(/within|by \d{4}/);
    });

    it("reads a database DATE (local midnight) as the day that was stored", () => {
      // new Date(y, m, d) is local midnight, exactly what node-pg returns for a DATE column.
      expect(formatNeededBy(new Date(2027, 3, 7))).toBe("2027-04-07");
      expect(formatNeededBy("2027-04-07")).toBe("2027-04-07");
    });

    it("refuses a value that is not a date instead of printing it", () => {
      expect(formatNeededBy("next Tuesday")).toBeNull();
      expect(formatNeededBy(new Date("nonsense"))).toBeNull();
      for (const message of ask({ neededBy: "next Tuesday" })) expect(message).not.toMatch(/ by next/);
    });
  });

  it("asks a question of a supplier whose capability is unstated", () => {
    const quiet = buildIntimations(
      rankSuppliers(requirement, [{ ...base, supplierId: "q", supplierName: "Quiet", envelopes: { flow_rate: base.envelopes.flow_rate } }]),
      { requirementLabel: requirement.label },
    )[0];

    expect(quiet.urgency).toBe("enquiry");
    expect(quiet.subject).toMatch(/Can you hold this specification/);
  });
});
