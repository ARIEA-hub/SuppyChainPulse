/**
 * Procurement arithmetic.
 *
 * Checked against hand-computable cases rather than against itself: an EOQ formula with a
 * transposed term still produces plausible-looking numbers, so the tests fix known answers.
 */
import { describe, expect, it } from "vitest";
import {
  economicOrderQuantity,
  evaluatePriceBreaks,
  inventoryCoverage,
  inverseNormalCdf,
  normalCdf,
  safetyStock,
} from "@/lib/procurement/inventory";
import { landedCost, transitTime, workingCapital } from "@/lib/procurement/landed-cost";

describe("inverseNormalCdf", () => {
  it("matches the standard service-level z-scores", () => {
    expect(inverseNormalCdf(0.5)).toBeCloseTo(0, 9);
    expect(inverseNormalCdf(0.9)).toBeCloseTo(1.2815515655, 6);
    expect(inverseNormalCdf(0.95)).toBeCloseTo(1.6448536269, 6);
    expect(inverseNormalCdf(0.975)).toBeCloseTo(1.9599639845, 6);
    expect(inverseNormalCdf(0.99)).toBeCloseTo(2.3263478740, 6);
    expect(inverseNormalCdf(0.999)).toBeCloseTo(3.0902323062, 5);
  });

  it("round-trips through the CDF", () => {
    for (const p of [0.01, 0.25, 0.6, 0.95, 0.995]) {
      expect(normalCdf(inverseNormalCdf(p))).toBeCloseTo(p, 6);
    }
  });

  it("refuses a service level that is not a probability", () => {
    expect(() => inverseNormalCdf(0)).toThrow(/strictly between 0 and 1/);
    expect(() => inverseNormalCdf(1)).toThrow(/strictly between 0 and 1/);
  });
});

describe("economicOrderQuantity", () => {
  // D=10,000, S=50, C=20, H=25% -> H per unit = 5; EOQ = sqrt(2*10000*50/5) = sqrt(200000) ~ 447.21
  const base = {
    annualDemandUnits: 10_000,
    orderingCostPerOrder: 50,
    unitCost: 20,
    holdingCostRatePerYear: 0.25,
  };

  it("computes Wilson's quantity", () => {
    const result = economicOrderQuantity(base);

    expect(result.economicOrderQuantity).toBeCloseTo(447.2136, 3);
    expect(result.ordersPerYear).toBeCloseTo(22.3607, 3);
    expect(result.cycleDays).toBeCloseTo(16.323, 2);
  });

  it("balances ordering and holding cost at the optimum, which is what EOQ means", () => {
    const result = economicOrderQuantity(base);

    expect(result.annualOrderingCost).toBeCloseTo(result.annualHoldingCost, 6);
    expect(result.annualOrderingCost).toBeCloseTo(1118.0339, 3);
  });

  it("includes purchase cost in the total, so options are comparable", () => {
    const result = economicOrderQuantity(base);

    expect(result.annualPurchaseCost).toBe(200_000);
    expect(result.totalAnnualCost).toBeCloseTo(200_000 + 1118.0339 * 2, 2);
  });

  it("respects a supplier minimum and prices the penalty", () => {
    const result = economicOrderQuantity({ ...base, minimumOrderUnits: 1000 });

    expect(result.recommendedOrderUnits).toBe(1000);
    // Ordering 2.2x the optimum costs 764 a year more on a 203,000 book: real, but under 0.4% of
    // total cost. The flat-curve rule of thumb holds near the optimum, not this far from it.
    expect(result.constraintPenalty).toBeCloseTo(763.932, 2);
    expect(result.constraintPenalty / result.totalAnnualCost).toBeLessThan(0.004);
  });

  it("leaves a minimum below the optimum alone", () => {
    expect(economicOrderQuantity({ ...base, minimumOrderUnits: 100 }).recommendedOrderUnits).toBeCloseTo(447.2136, 3);
  });

  it("rejects impossible inputs instead of returning a number", () => {
    expect(() => economicOrderQuantity({ ...base, annualDemandUnits: 0 })).toThrow(/positive/);
    expect(() => economicOrderQuantity({ ...base, unitCost: -5 })).toThrow(/positive/);
  });
});

describe("safetyStock", () => {
  it("includes lead-time variability, not just demand variability", () => {
    const steadySupplier = safetyStock({
      serviceLevel: 0.95,
      demandMeanPerDay: 100,
      demandStdDevPerDay: 20,
      leadTimeMeanDays: 9,
      leadTimeStdDevDays: 0,
    });
    const erraticSupplier = safetyStock({
      serviceLevel: 0.95,
      demandMeanPerDay: 100,
      demandStdDevPerDay: 20,
      leadTimeMeanDays: 9,
      leadTimeStdDevDays: 2,
    });

    // sqrt(9 * 400) = 60; z=1.6449 -> ~98.7
    expect(steadySupplier.safetyStockUnits).toBeCloseTo(1.6448536269 * 60, 3);
    // sqrt(9*400 + 100^2*4) = sqrt(43600) ~ 208.8 — more than three times the stock.
    expect(erraticSupplier.safetyStockUnits).toBeCloseTo(1.6448536269 * Math.sqrt(43_600), 3);
    expect(erraticSupplier.safetyStockUnits / steadySupplier.safetyStockUnits).toBeGreaterThan(3);
  });

  it("attributes the variance, because the remedy differs", () => {
    const result = safetyStock({
      serviceLevel: 0.95,
      demandMeanPerDay: 100,
      demandStdDevPerDay: 20,
      leadTimeMeanDays: 9,
      leadTimeStdDevDays: 2,
    });

    // 40,000 of 43,600 comes from the supplier being unpredictable.
    expect(result.leadTimeVarianceShare).toBeCloseTo(40_000 / 43_600, 6);
  });

  it("adds safety stock to lead-time demand for the reorder point", () => {
    const result = safetyStock({
      serviceLevel: 0.95,
      demandMeanPerDay: 100,
      demandStdDevPerDay: 20,
      leadTimeMeanDays: 9,
      leadTimeStdDevDays: 0,
    });

    expect(result.leadTimeDemandUnits).toBe(900);
    expect(result.reorderPointUnits).toBeCloseTo(900 + result.safetyStockUnits, 9);
  });

  it("needs no safety stock when nothing varies", () => {
    const result = safetyStock({
      serviceLevel: 0.95,
      demandMeanPerDay: 50,
      demandStdDevPerDay: 0,
      leadTimeMeanDays: 7,
      leadTimeStdDevDays: 0,
    });

    expect(result.safetyStockUnits).toBe(0);
    expect(result.reorderPointUnits).toBe(350);
  });

  it("costs more stock for a higher service level", () => {
    const common = { demandMeanPerDay: 100, demandStdDevPerDay: 20, leadTimeMeanDays: 9, leadTimeStdDevDays: 1 };
    const at95 = safetyStock({ ...common, serviceLevel: 0.95 }).safetyStockUnits;
    const at99 = safetyStock({ ...common, serviceLevel: 0.99 }).safetyStockUnits;

    expect(at99).toBeGreaterThan(at95 * 1.4);
  });
});

describe("inventoryCoverage", () => {
  const asOf = new Date("2026-10-20T00:00:00Z");

  it("says how long stock lasts and when it runs out", () => {
    const result = inventoryCoverage({ onHandUnits: 1200, demandMeanPerDay: 100, leadTimeMeanDays: 9 }, asOf);

    expect(result.daysOfCoverage).toBe(12);
    expect(result.stockOutDate.toISOString().slice(0, 10)).toBe("2026-11-01");
    expect(result.belowLeadTime).toBe(false);
  });

  it("flags the point where a shortage can no longer be avoided", () => {
    // Seven days of stock against a nine-day lead time: ordering today still arrives late.
    const result = inventoryCoverage({ onHandUnits: 700, demandMeanPerDay: 100, leadTimeMeanDays: 9 }, asOf);

    expect(result.belowLeadTime).toBe(true);
  });

  it("counts goods already on order separately", () => {
    const result = inventoryCoverage(
      { onHandUnits: 700, onOrderUnits: 900, demandMeanPerDay: 100, leadTimeMeanDays: 9 },
      asOf,
    );

    expect(result.daysOfCoverage).toBe(7);
    expect(result.daysOfCoverageWithOnOrder).toBe(16);
  });

  it("says when to reorder, and when that moment has passed", () => {
    const soon = inventoryCoverage(
      { onHandUnits: 1200, demandMeanPerDay: 100, leadTimeMeanDays: 9, reorderPointUnits: 1000 },
      asOf,
    );
    const late = inventoryCoverage(
      { onHandUnits: 800, demandMeanPerDay: 100, leadTimeMeanDays: 9, reorderPointUnits: 1000 },
      asOf,
    );

    expect(soon.reorderNow).toBe(false);
    expect(soon.daysUntilReorder).toBe(2);
    expect(late.reorderNow).toBe(true);
    expect(late.daysUntilReorder).toBe(-2);
  });
});

describe("evaluatePriceBreaks", () => {
  const demand = { annualDemandUnits: 10_000, orderingCostPerOrder: 50, holdingCostRatePerYear: 0.25 };

  it("takes a discount that genuinely pays", () => {
    const result = evaluatePriceBreaks(demand, [
      { minimumUnits: 1, unitCost: 20 },
      { minimumUnits: 2000, unitCost: 18 },
    ]);

    // 10% off 200,000 is 20,000 a year; the extra holding cost is nowhere near that.
    expect(result.best.unitCost).toBe(18);
    expect(result.savingVersusBase).toBeGreaterThan(15_000);
  });

  it("refuses a discount that costs more than it saves once holding cost is counted", () => {
    const result = evaluatePriceBreaks(demand, [
      { minimumUnits: 1, unitCost: 20 },
      // A fifth of a percent off, in exchange for holding 200,000 units.
      { minimumUnits: 200_000, unitCost: 19.96 },
    ]);

    expect(result.best.unitCost).toBe(20);
    expect(result.savingVersusBase).toBe(0);
  });

  it("orders the tier minimum when the optimum falls below it", () => {
    const result = evaluatePriceBreaks(demand, [{ minimumUnits: 5000, unitCost: 18 }]);

    expect(result.best.orderUnits).toBe(5000);
  });

  it("requires at least one price", () => {
    expect(() => evaluatePriceBreaks(demand, [])).toThrow(/at least one price break/i);
  });
});

describe("landedCost", () => {
  const base = {
    quantity: 1000,
    unitPriceForeign: 10,
    exchangeRate: 83,
    freight: 50_000,
    insurance: 5_000,
    basicDutyRate: 0.075,
    socialWelfareSurchargeRate: 0.1,
    importTaxRate: 0.18,
    clearingAndHandling: 15_000,
  };

  it("assesses duty on CIF, not on the invoice", () => {
    const result = landedCost(base);

    expect(result.goodsValue).toBe(830_000);
    expect(result.cifValue).toBe(885_000);
    // Duty on CIF, not on the 830,000 of goods.
    expect(result.basicDuty).toBeCloseTo(66_375, 6);
    expect(result.socialWelfareSurcharge).toBeCloseTo(6_637.5, 6);
  });

  it("charges import tax on duty as well as goods", () => {
    const result = landedCost(base);

    // 0.18 * (885,000 + 66,375 + 6,637.5)
    expect(result.importTax).toBeCloseTo(0.18 * 958_012.5, 6);
  });

  it("keeps recoverable tax out of inventory value but inside the cash outlay", () => {
    const result = landedCost(base);

    expect(result.recoverableTax).toBeCloseTo(result.importTax, 9);
    expect(result.irrecoverableTax).toBe(0);
    expect(result.totalLandedCost).toBeCloseTo(885_000 + 66_375 + 6_637.5 + 15_000, 6);
    expect(result.cashOutlay).toBeCloseTo(result.totalLandedCost + result.importTax, 6);
  });

  it("capitalises the tax when it cannot be credited", () => {
    const result = landedCost({ ...base, importTaxRecoverable: false });

    expect(result.irrecoverableTax).toBeCloseTo(result.importTax, 9);
    expect(result.totalLandedCost).toBeGreaterThan(landedCost(base).totalLandedCost);
  });

  it("charges for the capital tied up in transit", () => {
    const withFinance = landedCost({ ...base, costOfCapitalPerYear: 0.12, transitDays: 30 });

    // 885,000 * 0.12 * 30/365
    expect(withFinance.financeCost).toBeCloseTo(885_000 * 0.12 * (30 / 365), 6);
  });

  it("reports the uplift over the invoice, which is the number that surprises people", () => {
    const result = landedCost(base);

    expect(result.upliftOverInvoice).toBeGreaterThan(0.16);
    expect(result.landedCostPerUnit).toBeCloseTo(result.totalLandedCost / 1000, 9);
  });

  it("breaks the cost down into shares that sum to one", () => {
    const result = landedCost(base);
    const total = result.breakdown.reduce((sum, entry) => sum + entry.shareOfLanded, 0);

    expect(total).toBeCloseTo(1, 9);
  });

  it("rejects a zero quantity rather than dividing by it", () => {
    expect(() => landedCost({ ...base, quantity: 0 })).toThrow(/positive/);
  });
});

describe("transitTime", () => {
  it("adds legs and compounds their variance", () => {
    const result = transitTime(
      [
        { description: "Factory to port", days: 3, stdDevDays: 1 },
        { description: "Ocean", days: 24, stdDevDays: 4 },
        { description: "Customs", days: 4, stdDevDays: 3 },
      ],
      new Date("2026-10-20T00:00:00Z"),
    );

    expect(result.totalDays).toBe(31);
    // Variance adds: sqrt(1 + 16 + 9) = sqrt(26)
    expect(result.stdDevDays).toBeCloseTo(Math.sqrt(26), 9);
    expect(result.p95Days).toBeCloseTo(31 + 1.645 * Math.sqrt(26), 6);
  });

  it("gives a date to plan on, later than the average", () => {
    const result = transitTime([{ description: "Ocean", days: 24, stdDevDays: 4 }], new Date("2026-10-20T00:00:00Z"));

    expect(result.p95ArrivalDate.getTime()).toBeGreaterThan(result.arrivalDate.getTime());
  });

  it("requires at least one leg", () => {
    expect(() => transitTime([])).toThrow(/at least one transit leg/i);
  });
});

describe("workingCapital", () => {
  it("computes the cash conversion cycle and what it costs to finance", () => {
    const result = workingCapital({
      daysInventoryOutstanding: 60,
      daysSalesOutstanding: 45,
      daysPayableOutstanding: 30,
      annualCostOfGoods: 3_650_000,
      costOfCapitalPerYear: 0.12,
    });

    expect(result.cashConversionCycleDays).toBe(75);
    // 10,000 a day * 75 days
    expect(result.workingCapitalRequired).toBeCloseTo(750_000, 6);
    expect(result.annualFinancingCost).toBeCloseTo(90_000, 6);
  });

  it("shows supplier terms as worth exactly as much as stock reduction", () => {
    const common = {
      daysSalesOutstanding: 45,
      annualCostOfGoods: 3_650_000,
      costOfCapitalPerYear: 0.12,
    };
    const lessStock = workingCapital({ ...common, daysInventoryOutstanding: 50, daysPayableOutstanding: 30 });
    const longerTerms = workingCapital({ ...common, daysInventoryOutstanding: 60, daysPayableOutstanding: 40 });

    expect(lessStock.cashConversionCycleDays).toBe(longerTerms.cashConversionCycleDays);
    expect(lessStock.annualFinancingCost).toBeCloseTo(longerTerms.annualFinancingCost, 9);
  });

  it("reports a negative cycle, which is suppliers financing the business", () => {
    const result = workingCapital({
      daysInventoryOutstanding: 20,
      daysSalesOutstanding: 5,
      daysPayableOutstanding: 60,
      annualCostOfGoods: 3_650_000,
      costOfCapitalPerYear: 0.12,
    });

    expect(result.cashConversionCycleDays).toBe(-35);
    expect(result.workingCapitalRequired).toBeLessThan(0);
  });
});
