import { describe, expect, it } from "vitest";
import { cashTimeline, decide, renderDecisionMarkdown } from "@/lib/finance/decision";
import { breakEven, compareOptions, evaluateOption, scaled, sensitivity, type DecisionContext, type SourcingOption } from "@/lib/finance/options";

const context: DecisionContext = { demandMeanPerDay: 20, demandStdDevPerDay: 5, serviceLevel: 0.95, holdingCostRate: 0.2, costOfCapitalPerYear: 0.1 };

const imported: SourcingOption = {
  id: "import",
  label: "Import",
  landed: { quantity: 1000, unitPriceForeign: 10, exchangeRate: 80, freight: 40000, insurance: 2000, basicDutyRate: 0.1, importTaxRate: 0.18, importTaxRecoverable: true },
  leadTimeDays: 50,
  leadTimeSdDays: 8,
  paymentTermsDays: 30,
};
const domestic: SourcingOption = {
  id: "domestic",
  label: "Domestic",
  landed: { quantity: 1000, unitPriceForeign: 900, exchangeRate: 1, freight: 5000, insurance: 0, basicDutyRate: 0 },
  leadTimeDays: 14,
  leadTimeSdDays: 2,
};

describe("effective cost", () => {
  it("reuses landed cost: duty is charged on CIF, not on the invoice", () => {
    const r = evaluateOption({ ...imported, paymentTermsDays: 0, leadTimeSdDays: 0 }, { ...context, demandStdDevPerDay: 0 });
    // goods 800000, CIF 842000, duty 84200; recoverable tax stays out of cost.
    expect(r.landed.basicDuty).toBeCloseTo(84_200, 6);
    expect(r.landed.recoverableTax).toBeGreaterThan(0);
  });

  it("an unreliable supplier carries more safety stock than a steady one", () => {
    const steady = evaluateOption({ ...imported, leadTimeSdDays: 0 }, context);
    const erratic = evaluateOption({ ...imported, leadTimeSdDays: 10 }, context);
    expect(erratic.safetyStockUnits).toBeGreaterThan(steady.safetyStockUnits);
    expect(erratic.effectiveUnitCost).toBeGreaterThan(steady.effectiveUnitCost);
  });

  it("longer payment terms lower the effective cost", () => {
    expect(evaluateOption({ ...imported, paymentTermsDays: 90 }, context).effectiveUnitCost).toBeLessThan(
      evaluateOption({ ...imported, paymentTermsDays: 0 }, context).effectiveUnitCost,
    );
  });

  it("refuses an empty or duplicated option list", () => {
    expect(() => compareOptions([], context)).toThrow();
    expect(() => compareOptions([imported, imported], context)).toThrow(/unique/);
  });
});

describe("sensitivity", () => {
  it("lists the largest mover first and moves no input it was not asked to", () => {
    const rows = sensitivity(imported, context);
    expect(rows[0].spread).toBeGreaterThanOrEqual(rows[1].spread);
    expect(["unitPrice", "exchangeRate"]).toContain(rows[0].driver);
  });
  it("scaling is pure", () => {
    const before = JSON.stringify(imported);
    scaled(imported, "basicDutyRate", 2);
    expect(JSON.stringify(imported)).toBe(before);
  });
  it("rejects a nonsense swing", () => {
    expect(() => sensitivity(imported, context, 1.5)).toThrow();
  });
});

describe("break-even", () => {
  it("at the reported value the two options really do cost the same", () => {
    const b = breakEven(imported, domestic, context, "basicDutyRate");
    expect(b.value).not.toBeNull();
    const atBreakEven = evaluateOption({ ...imported, landed: { ...imported.landed, basicDutyRate: b.value! } }, context).effectiveUnitCost;
    expect(atBreakEven).toBeCloseTo(evaluateOption(domestic, context).effectiveUnitCost, 4);
  });
  it("says null, not a made-up number, when nothing in range flips it", () => {
    expect(breakEven(imported, domestic, context, "leadTimeSdDays").value).toBeNull();
  });
});

describe("the decision", () => {
  it("ranks by effective cost and names a close call", () => {
    const d = decide([imported, domestic], context);
    expect(d.results[0].effectiveUnitCost).toBeLessThanOrEqual(d.results[1].effectiveUnitCost);
    const nearly: SourcingOption = { ...domestic, id: "nearly", landed: { ...domestic.landed, unitPriceForeign: 900 + 0.5 } };
    const closeA = decide([domestic, nearly], context);
    expect(closeA.closeCall).toBe(true);
  });
  it("a clear win is not called close", () => {
    const cheap: SourcingOption = { ...domestic, id: "cheap", landed: { ...domestic.landed, unitPriceForeign: 100 } };
    expect(decide([cheap, domestic], context).closeCall).toBe(false);
  });
  it("one option is stated as uncompared, not as a win", () => {
    const d = decide([domestic], context);
    expect(renderDecisionMarkdown("T", [domestic], context, d)).toMatch(/nothing to compare/);
  });
  it("prints every assumption", () => {
    const md = renderDecisionMarkdown("T", [imported, domestic], context, decide([imported, domestic], context));
    expect(md).toMatch(/Assumptions \(all of them\)/);
    expect(md).toMatch(/service level 95\.0%/);
    expect(md).toMatch(/duty 10\.0%/);
  });
});

describe("cash timeline", () => {
  it("recoverable tax comes back later, so peak cash exceeds the cost that reaches the books", () => {
    const result = evaluateOption({ ...imported, paymentTermsDays: 0 }, context);
    const { events, peakCash } = cashTimeline({ ...imported, paymentTermsDays: 0 }, result);
    expect(events.at(-1)!.amount).toBeCloseTo(result.landed.recoverableTax, 6);
    expect(-peakCash).toBeGreaterThan(result.landed.totalLandedCost);
  });
  it("the net of every event is the cost that reaches the books", () => {
    const result = evaluateOption(imported, context);
    const { events } = cashTimeline(imported, result);
    expect(-events.at(-1)!.cumulative).toBeCloseTo(result.landed.totalLandedCost - result.landed.financeCost, 4);
  });
});
