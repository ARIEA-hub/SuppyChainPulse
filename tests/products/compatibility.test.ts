/**
 * Units and product compatibility.
 *
 * The two tests that carry the most weight are the ones about silence and about units: a part whose
 * pressure rating is simply not stated must never come back compatible, and a pump quoted in L/min
 * must not be rejected for a duty quoted in m³/h.
 */
import { describe, expect, it } from "vitest";
import {
  convert,
  DimensionMismatchError,
  isKnownUnit,
  toCanonical,
  UnknownUnitError,
  unitDimension,
} from "@/lib/products/units";
import {
  evaluateCompatibility,
  rankAlternatives,
  type ProductSpecification,
  type Requirement,
} from "@/lib/products/compatibility";

describe("unit conversion", () => {
  it("uses exact definitions exactly", () => {
    // An inch is defined as 25.4 mm and a pound as 0.45359237 kg.
    expect(convert(1, "in", "mm")).toBe(25.4);
    expect(convert(1, "lb", "kg")).toBe(0.45359237);
    expect(convert(1, "ft", "mm")).toBeCloseTo(304.8, 9);
  });

  it("converts flow between the units suppliers actually quote", () => {
    // 30 m3/h is exactly 500 L/min — the match an unconverted comparison would reject.
    expect(convert(30, "m3/h", "l/min")).toBeCloseTo(500, 9);
    expect(convert(500, "lpm", "m3/h")).toBeCloseTo(30, 9);
  });

  it("treats temperature as affine, not as a scale factor", () => {
    expect(convert(0, "c", "f")).toBeCloseTo(32, 9);
    expect(convert(100, "c", "f")).toBeCloseTo(212, 9);
    expect(convert(-40, "c", "f")).toBeCloseTo(-40, 9);
    expect(convert(273.15, "k", "c")).toBeCloseTo(0, 9);
    // A naive factor-only conversion gets this one wrong.
    expect(convert(20, "c", "k")).toBeCloseTo(293.15, 9);
  });

  it("round-trips without drift", () => {
    for (const [value, from, to] of [
      [7.5, "bar", "psi"],
      [1200, "mm", "ft"],
      [45, "f", "k"],
      [3, "hp", "kw"],
    ] as const) {
      expect(convert(convert(value, from, to), to, from)).toBeCloseTo(value, 8);
    }
  });

  it("normalises how units are written", () => {
    expect(isKnownUnit("M3/H")).toBe(true);
    expect(isKnownUnit("m³/h")).toBe(true);
    expect(isKnownUnit("°C")).toBe(true);
    expect(unitDimension(" KPA ")).toBe("pressure");
  });

  it("refuses an unknown unit instead of comparing raw numbers", () => {
    expect(() => convert(1, "widgets", "mm")).toThrow(UnknownUnitError);
    expect(() => convert(1, "mm", "furlong")).toThrow(UnknownUnitError);
  });

  it("refuses to convert between different kinds of quantity", () => {
    expect(() => convert(1, "kg", "mm")).toThrow(DimensionMismatchError);
  });

  it("canonicalises to one unit per dimension", () => {
    expect(toCanonical(1, "bar")).toEqual({ value: 100, unit: "kpa", dimension: "pressure" });
    expect(toCanonical(1, "m")).toEqual({ value: 1000, unit: "mm", dimension: "length" });
  });
});

// A realistic duty: an industrial coolant pump.
const requirement: Requirement = {
  requirementId: "req-coolant-pump",
  label: "Coolant circulation pump, data hall",
  attributes: [
    {
      key: "flow_rate",
      label: "Flow rate",
      comparator: "at_least",
      expected: { type: "number", value: 30, unit: "m3/h" },
      severity: "blocking",
    },
    {
      key: "max_pressure",
      label: "Maximum working pressure",
      comparator: "at_least",
      expected: { type: "number", value: 10, unit: "bar" },
      severity: "blocking",
    },
    {
      key: "wetted_material",
      label: "Wetted material",
      comparator: "one_of",
      expected: { type: "list", values: ["SS316", "SS316L"] },
      severity: "blocking",
    },
    {
      key: "certifications",
      label: "Certifications",
      comparator: "includes_all",
      expected: { type: "list", values: ["CE", "ISO 9001"] },
      severity: "blocking",
    },
    {
      key: "inlet_size",
      label: "Inlet size",
      comparator: "equals",
      expected: { type: "number", value: 50, unit: "mm" },
      severity: "advisory",
      tolerance: 0.05,
    },
  ],
};

const compliantPump: ProductSpecification = {
  productId: "pump-a",
  name: "Alpha IC-500",
  attributes: {
    // Quoted in L/min: exactly the required 30 m3/h.
    flow_rate: { type: "number", value: 500, unit: "l/min" },
    max_pressure: { type: "number", value: 150, unit: "psi" },
    wetted_material: { type: "text", value: "ss316l" },
    certifications: { type: "list", values: ["CE", "ISO 9001", "ATEX"] },
    inlet_size: { type: "number", value: 2, unit: "in" },
  },
};

describe("evaluateCompatibility", () => {
  it("accepts a part that meets the duty, converting units to do so", () => {
    const report = evaluateCompatibility(requirement, compliantPump);

    expect(report.verdict).toBe("compatible");
    expect(report.blockingFailures).toEqual([]);
    // 500 L/min against 30 m3/h: identical, and only a converting engine sees it.
    expect(report.findings.find((finding) => finding.key === "flow_rate")?.verdict).toBe("pass");
    // 150 psi is about 10.34 bar, so it clears a 10 bar requirement.
    expect(report.findings.find((finding) => finding.key === "max_pressure")?.verdict).toBe("pass");
  });

  it("treats an unstated attribute as unknown, never as a pass", () => {
    const silent: ProductSpecification = {
      ...compliantPump,
      productId: "pump-silent",
      attributes: { ...compliantPump.attributes },
    };
    delete silent.attributes.max_pressure;

    const report = evaluateCompatibility(requirement, silent);

    expect(report.verdict).toBe("indeterminate");
    expect(report.unknowns.map((finding) => finding.key)).toContain("max_pressure");
    expect(report.unknowns[0].explanation).toMatch(/an unstated value is not a passing one/);
  });

  it("rejects a part that misses a blocking requirement", () => {
    const weak: ProductSpecification = {
      productId: "pump-weak",
      name: "Budget 200",
      attributes: { ...compliantPump.attributes, flow_rate: { type: "number", value: 200, unit: "l/min" } },
    };

    const report = evaluateCompatibility(requirement, weak);

    expect(report.verdict).toBe("incompatible");
    expect(report.blockingFailures[0].key).toBe("flow_rate");
    expect(report.blockingFailures[0].explanation).toMatch(/does not meet the requirement of at least/);
  });

  it("rejects the wrong material even when everything else fits", () => {
    const wrongMaterial: ProductSpecification = {
      productId: "pump-304",
      name: "Alpha IC-500 (304)",
      attributes: { ...compliantPump.attributes, wetted_material: { type: "text", value: "SS304" } },
    };

    const report = evaluateCompatibility(requirement, wrongMaterial);

    expect(report.verdict).toBe("incompatible");
    expect(report.blockingFailures[0].explanation).toMatch(/not among the accepted options/);
  });

  it("names exactly which certifications are missing", () => {
    const uncertified: ProductSpecification = {
      productId: "pump-uncert",
      name: "Grey import",
      attributes: { ...compliantPump.attributes, certifications: { type: "list", values: ["ISO 9001"] } },
    };

    const report = evaluateCompatibility(requirement, uncertified);

    expect(report.blockingFailures[0].explanation).toBe("Missing: CE.");
  });

  it("lets an advisory mismatch through, but reports it", () => {
    const oddInlet: ProductSpecification = {
      productId: "pump-odd",
      name: "Alpha IC-500 DN65",
      attributes: { ...compliantPump.attributes, inlet_size: { type: "number", value: 65, unit: "mm" } },
    };

    const report = evaluateCompatibility(requirement, oddInlet);

    expect(report.verdict).toBe("compatible");
    expect(report.findings.find((finding) => finding.key === "inlet_size")?.verdict).toBe("fail");
    expect(report.score).toBeLessThan(1);
  });

  it("honours a stated tolerance", () => {
    // 2 inches is 50.8 mm: outside an exact 50 mm, inside a 5% tolerance.
    expect(
      evaluateCompatibility(requirement, compliantPump).findings.find((finding) => finding.key === "inlet_size")
        ?.verdict,
    ).toBe("pass");
  });

  it("does not compare quantities of different kinds", () => {
    const nonsense: ProductSpecification = {
      productId: "pump-nonsense",
      name: "Mislabelled",
      attributes: { ...compliantPump.attributes, flow_rate: { type: "number", value: 500, unit: "kg" } },
    };

    const report = evaluateCompatibility(requirement, nonsense);

    expect(report.verdict).toBe("indeterminate");
    expect(report.unknowns[0].explanation).toMatch(/different kinds of quantity/);
  });

  it("reports an unknown unit as a data gap rather than a failure", () => {
    const strange: ProductSpecification = {
      productId: "pump-strange",
      name: "Unknown units",
      attributes: { ...compliantPump.attributes, flow_rate: { type: "number", value: 7, unit: "gallons per fortnight" } },
    };

    const report = evaluateCompatibility(requirement, strange);

    expect(report.verdict).toBe("indeterminate");
    expect(report.unknowns[0].explanation).toMatch(/is not a known unit/);
  });
});

describe("rankAlternatives", () => {
  it("puts a part that fits above a higher-scoring part that does not", () => {
    // One blocking attribute and five advisory ones, so a part can fail the blocking test and still
    // out-score one that passes it. Ranking must ignore that, which is the whole point of having a
    // verdict as well as a score.
    const mixed: Requirement = {
      requirementId: "req-mixed",
      label: "Pump with many preferences",
      attributes: [
        {
          key: "wetted_material",
          label: "Wetted material",
          comparator: "one_of",
          expected: { type: "list", values: ["SS316"] },
          severity: "blocking",
        },
        ...["colour", "finish", "badge", "manual_language", "packaging"].map((key) => ({
          key,
          label: key,
          comparator: "equals" as const,
          expected: { type: "text" as const, value: "preferred" },
          severity: "advisory" as const,
        })),
      ],
    };

    const prettyButWrong: ProductSpecification = {
      productId: "pretty",
      name: "Every preference, wrong steel",
      attributes: {
        wetted_material: { type: "text", value: "SS304" },
        colour: { type: "text", value: "preferred" },
        finish: { type: "text", value: "preferred" },
        badge: { type: "text", value: "preferred" },
        manual_language: { type: "text", value: "preferred" },
        packaging: { type: "text", value: "preferred" },
      },
    };
    const plainButRight: ProductSpecification = {
      productId: "plain",
      name: "Right steel, no preferences met",
      attributes: {
        wetted_material: { type: "text", value: "SS316" },
        colour: { type: "text", value: "other" },
        finish: { type: "text", value: "other" },
        badge: { type: "text", value: "other" },
        manual_language: { type: "text", value: "other" },
        packaging: { type: "text", value: "other" },
      },
    };

    const ranked = rankAlternatives(mixed, [prettyButWrong, plainButRight]);

    expect(ranked[0].productId).toBe("plain");
    expect(ranked[0].verdict).toBe("compatible");
    expect(ranked[1].verdict).toBe("incompatible");
    // 5 of 8 weight against 3 of 8: the unusable part scores higher and still ranks second.
    expect(ranked[1].score).toBeGreaterThan(ranked[0].score);
  });

  it("orders compatible, then indeterminate, then incompatible", () => {
    const indeterminate: ProductSpecification = { productId: "indet", name: "Unstated", attributes: {} };
    const incompatible: ProductSpecification = {
      productId: "incompat",
      name: "Too small",
      attributes: { ...compliantPump.attributes, flow_rate: { type: "number", value: 10, unit: "l/min" } },
    };

    const ranked = rankAlternatives(requirement, [incompatible, indeterminate, compliantPump]);

    expect(ranked.map((entry) => entry.verdict)).toEqual(["compatible", "indeterminate", "incompatible"]);
  });
});
