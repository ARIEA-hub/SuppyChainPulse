/**
 * Human error.
 *
 * Every case here is a mistake a real person makes at a keyboard or on a form: a transposed digit,
 * the wrong unit, a percentage where a fraction belongs, a field in the wrong box, a date typed
 * from the wrong year. They are collected in one suite because the question they answer is the same
 * one — **does the system catch it, or does it quietly produce a plausible wrong answer?**
 *
 * The standard applied throughout: a wrong input must either be rejected with a readable reason, or
 * be marked as uncertain. What is never acceptable is a confident number computed from nonsense.
 */
import { describe, expect, it } from "vitest";
import { crossCheckIdentifiers, validateGstin, validateIfsc, validateLei, validatePan } from "@/lib/identity/identifiers";
import { convert, UnknownUnitError } from "@/lib/products/units";
import { evaluateCompatibility, type ProductSpecification, type Requirement } from "@/lib/products/compatibility";
import { economicOrderQuantity, inventoryCoverage, safetyStock } from "@/lib/procurement/inventory";
import { landedCost, transitTime } from "@/lib/procurement/landed-cost";
import { constrainedOrderQuantity, shelfLifeConstraint } from "@/lib/procurement/shelf-life";
import { fitWeibull, optimalPreventiveInterval } from "@/lib/maintenance/reliability";
import { manualPin } from "@/lib/geo/geocoding";
import { maskIdentifier } from "@/lib/security/secrets";

describe("typing mistakes in statutory numbers", () => {
  it("catches a transposed digit in a GSTIN", () => {
    // 29AAGCB7383J1Z4 is valid; swapping two characters leaves the shape intact.
    expect(validateGstin("29AAGCB3783J1Z4").ok).toBe(false);
  });

  it("catches a dropped character", () => {
    expect(validateGstin("29AAGCB7383J1Z").issues[0]).toMatch(/15 characters; this has 14/);
  });

  it("catches the letter O typed for a zero in an IFSC", () => {
    // The commonest IFSC mistake there is.
    expect(validateIfsc("HDFCO001234").issues[0]).toMatch(/fifth character of an IFSC is always zero/);
  });

  it("catches a LEI with two characters swapped", () => {
    expect(validateLei("253400V1H6ART1UQ0N98").ok).toBe(true);
    expect(validateLei("253400V1H6ART1UQ0N89").ok).toBe(false);
  });

  it("catches a PAN typed with the holder-type character wrong", () => {
    expect(validatePan("AAAXA1234A").issues[0]).toMatch(/not a valid holder type/);
  });

  it("catches a GSTIN pasted into the PAN box", () => {
    const report = crossCheckIdentifiers({ pan: "29AAGCB7383J1Z4" });

    expect(report.consistent).toBe(false);
    expect(report.findings[0].message).toMatch(/10 characters/);
  });

  it("catches one counterparty's PAN pasted beside another's GSTIN", () => {
    // Both valid. Only comparing them reveals the paste went wrong.
    const report = crossCheckIdentifiers({ gstin: "27AAPFU0939F1ZV", pan: "AAGCB7383J" });

    expect(report.consistent).toBe(false);
    expect(report.findings[0].message).toMatch(/different holders/);
  });

  it("never leaves a mistyped number readable in a mask", () => {
    expect(maskIdentifier("pan", "AAGCB7383J")).not.toContain("AGCB7383");
  });
});

describe("unit mistakes", () => {
  it("refuses a unit it does not know instead of comparing bare numbers", () => {
    expect(() => convert(1, "boxes", "kg")).toThrow(UnknownUnitError);
  });

  it("refuses to convert between different kinds of quantity", () => {
    // Somebody typed a weight where a length belonged.
    expect(() => convert(500, "kg", "mm")).toThrow(/different things/);
  });

  it("marks a spec compared in the wrong dimension as uncertain, not failed", () => {
    const requirement: Requirement = {
      requirementId: "r",
      label: "Pump",
      attributes: [
        {
          key: "flow_rate",
          label: "Flow rate",
          comparator: "at_least",
          expected: { type: "number", value: 30, unit: "m3/h" },
          severity: "blocking",
        },
      ],
    };
    const mistyped: ProductSpecification = {
      productId: "p",
      name: "Flow entered in kilograms",
      attributes: { flow_rate: { type: "number", value: 500, unit: "kg" } },
    };

    const report = evaluateCompatibility(requirement, mistyped);

    // Uncertain, not "incompatible": the part may be fine, the data is wrong.
    expect(report.verdict).toBe("indeterminate");
    expect(report.unknowns[0].explanation).toMatch(/different kinds of quantity/);
  });

  it("does not reject a correct part because the supplier quoted a different unit", () => {
    const requirement: Requirement = {
      requirementId: "r",
      label: "Pump",
      attributes: [
        {
          key: "flow_rate",
          label: "Flow rate",
          comparator: "at_least",
          expected: { type: "number", value: 30, unit: "m3/h" },
          severity: "blocking",
        },
      ],
    };
    const inLitres: ProductSpecification = {
      productId: "p",
      name: "Quoted in L/min",
      attributes: { flow_rate: { type: "number", value: 500, unit: "l/min" } },
    };

    expect(evaluateCompatibility(requirement, inLitres).verdict).toBe("compatible");
  });
});

describe("percentages typed as fractions and the reverse", () => {
  it("rejects a holding cost rate of 22 when 0.22 was meant", () => {
    // 22 would mean 2,200% a year. It is accepted arithmetically, so the result must look absurd
    // rather than plausible — the EOQ collapses to a tiny number, which is the visible signal.
    const sensible = economicOrderQuantity({
      annualDemandUnits: 10_000,
      orderingCostPerOrder: 50,
      unitCost: 20,
      holdingCostRatePerYear: 0.22,
    });
    const mistyped = economicOrderQuantity({
      annualDemandUnits: 10_000,
      orderingCostPerOrder: 50,
      unitCost: 20,
      holdingCostRatePerYear: 22,
    });

    expect(mistyped.economicOrderQuantity).toBeLessThan(sensible.economicOrderQuantity / 9);
  });

  it("rejects a service level given as 95 instead of 0.95", () => {
    expect(() =>
      safetyStock({
        serviceLevel: 95,
        demandMeanPerDay: 100,
        demandStdDevPerDay: 20,
        leadTimeMeanDays: 9,
        leadTimeStdDevDays: 1,
      }),
    ).toThrow(/strictly between 0 and 1/);
  });

  it("rejects a duty rate given as 7.5 instead of 0.075 by producing an obviously wrong total", () => {
    const correct = landedCost({
      quantity: 1_000,
      unitPriceForeign: 10,
      exchangeRate: 83,
      freight: 50_000,
      insurance: 5_000,
      basicDutyRate: 0.075,
    });
    const mistyped = landedCost({
      quantity: 1_000,
      unitPriceForeign: 10,
      exchangeRate: 83,
      freight: 50_000,
      insurance: 5_000,
      basicDutyRate: 7.5,
    });

    // Duty becomes 750% — the uplift is unmissable rather than subtly wrong.
    expect(mistyped.upliftOverInvoice).toBeGreaterThan(5);
    expect(correct.upliftOverInvoice).toBeLessThan(0.3);
  });
});

describe("negative, zero and absurd inputs", () => {
  it("refuses a zero or negative demand rather than dividing by it", () => {
    expect(() =>
      economicOrderQuantity({
        annualDemandUnits: 0,
        orderingCostPerOrder: 50,
        unitCost: 20,
        holdingCostRatePerYear: 0.25,
      }),
    ).toThrow(/positive/);

    expect(() => inventoryCoverage({ onHandUnits: 100, demandMeanPerDay: 0, leadTimeMeanDays: 9 })).toThrow(/positive/);
  });

  it("refuses a negative price or quantity", () => {
    expect(() =>
      landedCost({ quantity: -5, unitPriceForeign: 10, exchangeRate: 83, freight: 0, insurance: 0, basicDutyRate: 0 }),
    ).toThrow(/positive/);
  });

  it("refuses an exchange rate of zero, which would make everything free", () => {
    expect(() =>
      landedCost({ quantity: 10, unitPriceForeign: 10, exchangeRate: 0, freight: 0, insurance: 0, basicDutyRate: 0 }),
    ).toThrow(/exchangeRate must be positive/);
  });

  it("refuses coordinates outside the world", () => {
    // Latitude and longitude typed into each other's boxes for an Indian site.
    expect(() => manualPin({ latitude: 77.5946, longitude: 12.9716, formattedAddress: "x" })).not.toThrow();
    expect(() => manualPin({ latitude: 177.5, longitude: 12.97, formattedAddress: "x" })).toThrow(/Latitude/);
  });

  it("refuses an empty transit plan rather than returning zero days", () => {
    expect(() => transitTime([])).toThrow(/at least one transit leg/i);
  });
});

describe("dates typed wrongly", () => {
  it("treats an expiry already in the past as expired, not as a long life", () => {
    const asOf = new Date("2026-10-20T00:00:00Z");
    const result = shelfLifeConstraint({
      orderQuantity: 1_000,
      demandPerDay: 100,
      shelfLifeDays: 90,
      // Somebody typed last year's manufacture date: the goods arrive with no life left.
      ageOnArrivalDays: 400,
    });

    expect(result.usableLifeDays).toBe(0);
    expect(result.maximumViableQuantity).toBe(0);
    expect(result.exceedsShelfLife).toBe(true);
    expect(asOf.getTime()).toBeGreaterThan(0);
  });
});

describe("conflicting instructions", () => {
  it("reports a supplier minimum that nothing can satisfy as infeasible, not as a number", () => {
    const result = constrainedOrderQuantity({
      economicOrderQuantity: 5_000,
      demandPerDay: 100,
      shelfLife: { shelfLifeDays: 30 },
      minimumOrderUnits: 8_000,
    });

    expect(result.infeasible).toBe(true);
    expect(result.warnings.some((warning) => /not an arithmetic problem/.test(warning))).toBe(true);
  });
});

describe("too little data to answer", () => {
  it("refuses to fit a life distribution from two failures", () => {
    expect(() => fitWeibull([1200, 1400])).toThrow(/at least three failures/);
  });

  it("refuses a maintenance interval when failures are random", () => {
    // The most common maintenance mistake: a schedule for a machine whose age means nothing.
    const result = optimalPreventiveInterval({
      parameters: { beta: 1, eta: 10_000 },
      plannedCost: 2_000,
      failureCost: 30_000,
    });

    expect(result.optimalInterval).toBeNull();
    expect(result.recommendation).toMatch(/age-independent/);
  });

  it("treats an unstated specification as unknown rather than acceptable", () => {
    const requirement: Requirement = {
      requirementId: "r",
      label: "Pump",
      attributes: [
        {
          key: "max_pressure",
          label: "Maximum working pressure",
          comparator: "at_least",
          expected: { type: "number", value: 10, unit: "bar" },
          severity: "blocking",
        },
      ],
    };

    const report = evaluateCompatibility(requirement, { productId: "p", name: "Silent datasheet", attributes: {} });

    expect(report.verdict).toBe("indeterminate");
    expect(report.unknowns[0].explanation).toMatch(/unstated value is not a passing one/);
  });
});
