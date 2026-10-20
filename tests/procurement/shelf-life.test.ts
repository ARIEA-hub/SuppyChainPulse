/**
 * Perishability, storage limits, and reliability maths.
 *
 * Checked against hand-computable cases. The reliability tests in particular assert the thing most
 * maintenance schedules get wrong: that an interval is only meaningful when the hazard rises.
 */
import { describe, expect, it } from "vitest";
import {
  constrainedOrderQuantity,
  planFifoIssue,
  shelfLifeConstraint,
  storageConstraint,
  type Batch,
} from "@/lib/procurement/shelf-life";
import {
  buildServiceSchedule,
  failureRegime,
  fitWeibull,
  forecastSpares,
  gamma,
  hazardAt,
  lifeAtFailureFraction,
  meanTimeBetweenFailures,
  optimalPreventiveInterval,
  reliabilityAt,
} from "@/lib/maintenance/reliability";

const asOf = new Date("2026-10-20T00:00:00Z");
const days = (count: number) => new Date(asOf.getTime() + count * 86_400_000);

describe("planFifoIssue", () => {
  const batches: Batch[] = [
    { batchId: "old", quantity: 300, receivedAt: days(-40), expiresAt: days(5) },
    { batchId: "mid", quantity: 300, receivedAt: days(-20), expiresAt: days(40) },
    { batchId: "new", quantity: 300, receivedAt: days(-5), expiresAt: days(80) },
  ];

  it("issues oldest first", () => {
    const plan = planFifoIssue(batches, 100, 5, asOf);

    expect(plan.issues[0].batchId).toBe("old");
    expect(plan.shortfall).toBe(0);
  });

  it("consumes a batch fully when demand outruns its expiry date", () => {
    // 100/day clears the 300-unit oldest batch in three days, comfortably before it expires on
    // day 5. Nothing is wasted, and claiming otherwise would be the easy wrong answer.
    const plan = planFifoIssue(batches, 100, 5, asOf);

    expect(plan.expiredQuantity).toBe(0);
  });

  it("counts stock that expires before slow demand can reach it", () => {
    // 30/day would need ten days to clear the oldest batch, but it expires on day 5: half of it
    // is issued and the other half is waste.
    const plan = planFifoIssue(batches, 30, 10, asOf);

    expect(plan.expiredQuantity).toBe(150);
    expect(plan.expiredBatches).toContain("old");
    expect(plan.issues[0]).toMatchObject({ batchId: "old", quantity: 150 });
  });

  it("writes off a batch that has already expired without issuing any of it", () => {
    const plan = planFifoIssue(
      [{ batchId: "gone", quantity: 50, receivedAt: days(-60), expiresAt: days(-1) }],
      10,
      5,
      asOf,
    );

    expect(plan.issues).toEqual([]);
    expect(plan.expiredQuantity).toBe(50);
    expect(plan.shortfall).toBe(50);
  });

  it("reports a shortfall when stock runs out", () => {
    const plan = planFifoIssue([{ batchId: "a", quantity: 100, receivedAt: days(-1), expiresAt: null }], 50, 10, asOf);

    expect(plan.shortfall).toBe(400);
  });

  it("never expires stock that does not perish", () => {
    const plan = planFifoIssue(
      [{ batchId: "steel", quantity: 10_000, receivedAt: days(-500), expiresAt: null }],
      100,
      30,
      asOf,
    );

    expect(plan.expiredQuantity).toBe(0);
  });
});

describe("shelfLifeConstraint", () => {
  it("caps the order at what can be consumed in its life", () => {
    // 90 days of life, 100 a day: 9,000 is the most that can be used.
    const result = shelfLifeConstraint({ orderQuantity: 12_000, demandPerDay: 100, shelfLifeDays: 90 });

    expect(result.maximumViableQuantity).toBe(9_000);
    expect(result.exceedsShelfLife).toBe(true);
    expect(result.wasteIfOrdered).toBe(3_000);
    expect(result.recommendedQuantity).toBe(9_000);
  });

  it("subtracts the life used up in transit", () => {
    // Three weeks on a ship is three weeks of shelf life already gone.
    const result = shelfLifeConstraint({
      orderQuantity: 12_000,
      demandPerDay: 100,
      shelfLifeDays: 90,
      ageOnArrivalDays: 21,
    });

    expect(result.usableLifeDays).toBe(69);
    expect(result.maximumViableQuantity).toBe(6_900);
  });

  it("honours a minimum remaining life requirement", () => {
    const result = shelfLifeConstraint({
      orderQuantity: 12_000,
      demandPerDay: 100,
      shelfLifeDays: 90,
      minimumRemainingFraction: 0.25,
    });

    expect(result.usableLifeDays).toBe(67.5);
  });

  it("leaves a quantity that fits within its life alone", () => {
    const result = shelfLifeConstraint({ orderQuantity: 5_000, demandPerDay: 100, shelfLifeDays: 90 });

    expect(result.exceedsShelfLife).toBe(false);
    expect(result.recommendedQuantity).toBe(5_000);
  });
});

describe("storageConstraint", () => {
  it("reports volume as the binding constraint when space runs out first", () => {
    const result = storageConstraint({
      orderQuantity: 1_000,
      unitVolumeM3: 0.5,
      availableVolumeM3: 300,
      occupiedVolumeM3: 100,
    });

    expect(result.requiredVolumeM3).toBe(500);
    expect(result.freeVolumeM3).toBe(200);
    expect(result.fits).toBe(false);
    expect(result.maximumQuantityByVolume).toBe(400);
    expect(result.bindingConstraint).toBe("volume");
  });

  it("reports weight when floor loading binds first — the dense-goods case", () => {
    // Steel: the cubic metres are there, the permitted load is not.
    const result = storageConstraint({
      orderQuantity: 1_000,
      unitVolumeM3: 0.1,
      availableVolumeM3: 1_000,
      unitWeightKg: 500,
      maximumWeightKg: 200_000,
    });

    expect(result.maximumQuantityByVolume).toBe(10_000);
    expect(result.maximumQuantityByWeight).toBe(400);
    expect(result.bindingConstraint).toBe("weight");
    expect(result.maximumQuantity).toBe(400);
  });

  it("says none binds when the order fits", () => {
    const result = storageConstraint({ orderQuantity: 100, unitVolumeM3: 0.5, availableVolumeM3: 300 });

    expect(result.fits).toBe(true);
    expect(result.bindingConstraint).toBe("none");
  });
});

describe("constrainedOrderQuantity", () => {
  it("takes the tightest limit and names it", () => {
    const result = constrainedOrderQuantity({
      economicOrderQuantity: 12_000,
      demandPerDay: 100,
      shelfLife: { shelfLifeDays: 90 },
      storage: { unitVolumeM3: 0.01, availableVolumeM3: 200 },
    });

    // Shelf life allows 9,000; storage allows 20,000. Shelf life binds.
    expect(result.recommendedQuantity).toBe(9_000);
    expect(result.bindingConstraint).toBe("shelf_life");
    expect(result.warnings.some((warning) => /expire unused/.test(warning))).toBe(true);
  });

  it("flags a supplier minimum that exceeds every physical limit as infeasible", () => {
    const result = constrainedOrderQuantity({
      economicOrderQuantity: 5_000,
      demandPerDay: 100,
      shelfLife: { shelfLifeDays: 30 },
      minimumOrderUnits: 8_000,
    });

    // 30 days at 100 a day is 3,000 usable; the supplier insists on 8,000.
    expect(result.infeasible).toBe(true);
    expect(result.bindingConstraint).toBe("supplier_minimum");
    expect(result.warnings.some((warning) => /not an arithmetic problem/.test(warning))).toBe(true);
  });

  it("leaves the economic quantity alone when nothing else binds", () => {
    const result = constrainedOrderQuantity({ economicOrderQuantity: 450, demandPerDay: 30 });

    expect(result.recommendedQuantity).toBe(450);
    expect(result.bindingConstraint).toBe("economic");
  });
});

describe("Weibull reliability", () => {
  it("computes the gamma function accurately", () => {
    expect(gamma(1)).toBeCloseTo(1, 10);
    expect(gamma(5)).toBeCloseTo(24, 8);
    expect(gamma(0.5)).toBeCloseTo(Math.sqrt(Math.PI), 10);
  });

  it("puts 63.2% of failures before the scale parameter, by definition", () => {
    expect(reliabilityAt(1000, { beta: 2, eta: 1000 })).toBeCloseTo(Math.exp(-1), 10);
  });

  it("classifies the three regimes", () => {
    expect(failureRegime(0.7)).toBe("infant_mortality");
    expect(failureRegime(1)).toBe("random");
    expect(failureRegime(2.5)).toBe("wear_out");
  });

  it("has a constant hazard at beta 1 and a rising one above it", () => {
    const random = { beta: 1, eta: 1000 };
    expect(hazardAt(100, random)).toBeCloseTo(hazardAt(900, random), 10);

    const wearing = { beta: 3, eta: 1000 };
    expect(hazardAt(900, wearing)).toBeGreaterThan(hazardAt(100, wearing));
  });

  it("gives MTBF as eta times gamma(1 + 1/beta)", () => {
    // At beta = 1 the Weibull is exponential and the mean is the scale.
    expect(meanTimeBetweenFailures({ beta: 1, eta: 1000 })).toBeCloseTo(1000, 6);
    expect(meanTimeBetweenFailures({ beta: 2, eta: 1000 })).toBeCloseTo(1000 * gamma(1.5), 6);
  });

  it("computes B10 life", () => {
    const b10 = lifeAtFailureFraction(0.1, { beta: 2, eta: 1000 });

    expect(reliabilityAt(b10, { beta: 2, eta: 1000 })).toBeCloseTo(0.9, 9);
  });

  it("shows why MTBF is not a schedule", () => {
    // At beta = 1, 63% have already failed by the mean. Servicing at MTBF is servicing late.
    const parameters = { beta: 1, eta: 1000 };
    const mtbf = meanTimeBetweenFailures(parameters);

    expect(1 - reliabilityAt(mtbf, parameters)).toBeCloseTo(0.632, 3);
  });
});

describe("fitWeibull", () => {
  it("recovers parameters from data generated by a known distribution", () => {
    const truth = { beta: 2.5, eta: 1200 };
    // Inverse-CDF sampling at evenly spaced quantiles: a clean sample from exactly this Weibull.
    const ages = Array.from({ length: 30 }, (_, index) => {
      const p = (index + 0.5) / 30;
      return truth.eta * Math.pow(-Math.log(1 - p), 1 / truth.beta);
    });

    const fitted = fitWeibull(ages);

    expect(fitted.beta).toBeCloseTo(truth.beta, 0);
    expect(fitted.eta).toBeCloseTo(truth.eta, -2);
    expect(fitted.rSquared).toBeGreaterThan(0.99);
  });

  it("refuses to fit from too few failures rather than inventing confidence", () => {
    expect(() => fitWeibull([1000, 1200])).toThrow(/at least three failures/);
  });
});

describe("optimalPreventiveInterval", () => {
  it("finds an interval when the machine wears out and failure is expensive", () => {
    const result = optimalPreventiveInterval({
      parameters: { beta: 3, eta: 10_000 },
      plannedCost: 2_000,
      failureCost: 30_000,
    });

    expect(result.regime).toBe("wear_out");
    expect(result.optimalInterval).not.toBeNull();
    // Replace well before the scale parameter, not at the mean.
    expect(result.optimalInterval as number).toBeLessThan(10_000);
    expect(result.savingPerUnitTime).toBeGreaterThan(0);
  });

  it("refuses an interval for random failures, because replacing healthy parts buys nothing", () => {
    const result = optimalPreventiveInterval({
      parameters: { beta: 1, eta: 10_000 },
      plannedCost: 2_000,
      failureCost: 30_000,
    });

    expect(result.regime).toBe("random");
    expect(result.optimalInterval).toBeNull();
    expect(result.recommendation).toMatch(/age-independent/);
  });

  it("refuses an interval during infant mortality, where replacement makes things worse", () => {
    const result = optimalPreventiveInterval({
      parameters: { beta: 0.6, eta: 10_000 },
      plannedCost: 2_000,
      failureCost: 30_000,
    });

    expect(result.optimalInterval).toBeNull();
    expect(result.recommendation).toMatch(/more likely to fail than the one it replaces/);
  });

  it("refuses when a failure costs no more than a planned replacement", () => {
    const result = optimalPreventiveInterval({
      parameters: { beta: 3, eta: 10_000 },
      plannedCost: 5_000,
      failureCost: 5_000,
    });

    expect(result.optimalInterval).toBeNull();
    expect(result.recommendation).toMatch(/Run to failure/);
  });
});

describe("forecastSpares", () => {
  it("uses conditional risk, so an old unit is correctly riskier than a new one", () => {
    const parameters = { beta: 3, eta: 10_000 };
    const result = forecastSpares({
      parameters,
      populationSize: 2,
      currentAges: [1_000, 9_000],
      horizon: 1_000,
    });

    const [young, old] = result.perUnitRisk;
    expect(old.failureProbability).toBeGreaterThan(young.failureProbability * 5);
  });

  it("recommends enough spares to meet the service level", () => {
    const result = forecastSpares({
      parameters: { beta: 2, eta: 5_000 },
      populationSize: 20,
      currentAges: Array.from({ length: 20 }, () => 4_000),
      horizon: 1_000,
      serviceLevel: 0.95,
    });

    expect(result.expectedFailures).toBeGreaterThan(0);
    // The service level must demand more than the mean, or it is not a service level.
    expect(result.recommendedSpares).toBeGreaterThan(result.expectedFailures);
  });

  it("asks for more spares at a higher service level", () => {
    const common = {
      parameters: { beta: 2, eta: 5_000 },
      populationSize: 10,
      currentAges: Array.from({ length: 10 }, () => 4_000),
      horizon: 1_000,
    };

    expect(forecastSpares({ ...common, serviceLevel: 0.99 }).recommendedSpares).toBeGreaterThanOrEqual(
      forecastSpares({ ...common, serviceLevel: 0.9 }).recommendedSpares,
    );
  });
});

describe("buildServiceSchedule", () => {
  it("orders the work list by what is due first and flags the overdue", () => {
    const schedule = buildServiceSchedule(
      [
        { assetId: "pump-A", currentAge: 9_500 },
        { assetId: "pump-B", currentAge: 2_000 },
        { assetId: "pump-C", currentAge: 7_500 },
      ],
      { beta: 3, eta: 10_000 },
      8_000,
      1_000,
    );

    expect(schedule[0].assetId).toBe("pump-A");
    expect(schedule[0].priority).toBe("overdue");
    expect(schedule[schedule.length - 1].assetId).toBe("pump-B");
    expect(schedule[schedule.length - 1].priority).toBe("monitor");
  });
});
