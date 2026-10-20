/**
 * Predicting machine failure, and deciding when to service and what to stock.
 *
 * The central mistake in maintenance planning is treating MTBF as a schedule. A pump with a 10,000
 * hour mean time between failures does not run 10,000 hours and then stop: if failures are random
 * (constant hazard) roughly 63% of units fail before the mean, and if the machine is wearing out
 * the distribution is tighter and earlier. Scheduling at the mean therefore services most machines
 * after they have already broken.
 *
 * So the model here is Weibull, which is the standard for mechanical life because its shape
 * parameter distinguishes the three regimes that demand different responses:
 *
 *   * **β < 1 — infant mortality.** Failures fall off with age. Preventive replacement actively
 *     makes things worse, because a new part is more likely to fail than the one it replaced.
 *     The answer is commissioning and quality, not a service interval.
 *   * **β = 1 — random.** Constant hazard, exponential life. Age tells you nothing, so preventive
 *     replacement is pure waste; condition monitoring or run-to-failure is correct.
 *   * **β > 1 — wear-out.** Hazard rises with age, and only here does a preventive interval pay.
 *
 * Reporting the regime matters as much as the number, because a confident interval computed for a
 * β ≈ 1 machine is a schedule for replacing healthy parts.
 */

function requirePositive(label: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${label} must be positive (received ${value}).`);
}

/** Lanczos approximation; accurate to about 1e-15 over the range reliability work needs. */
export function gamma(z: number): number {
  const g = 7;
  const coefficients = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (z < 0.5) return Math.PI / (Math.sin(Math.PI * z) * gamma(1 - z));
  const shifted = z - 1;
  let x = coefficients[0];
  for (let index = 1; index < g + 2; index += 1) x += coefficients[index] / (shifted + index);
  const t = shifted + g + 0.5;
  return Math.sqrt(2 * Math.PI) * Math.pow(t, shifted + 0.5) * Math.exp(-t) * x;
}

export type FailureRegime = "infant_mortality" | "random" | "wear_out";

export interface WeibullParameters {
  /** Shape. Below 1 improving, 1 random, above 1 wearing out. */
  beta: number;
  /** Scale, in the same units as the lives — the age by which 63.2% have failed. */
  eta: number;
}

export function failureRegime(beta: number): FailureRegime {
  if (beta < 0.95) return "infant_mortality";
  if (beta <= 1.05) return "random";
  return "wear_out";
}

/**
 * Fit a Weibull by median-rank regression — the method maintenance engineers actually use, because
 * it works on the handful of failures a real machine produces rather than needing hundreds.
 *
 * Benard's approximation to the median rank is used, as in standard reliability practice.
 */
export function fitWeibull(failureAges: readonly number[]): WeibullParameters & { sampleSize: number; rSquared: number } {
  const ages = [...failureAges].filter((age) => Number.isFinite(age) && age > 0).sort((a, b) => a - b);
  if (ages.length < 3) {
    throw new Error(
      `Fitting a life distribution needs at least three failures; ${ages.length} given. With fewer, use the ` +
        `manufacturer's figure and say that is what you are doing.`,
    );
  }

  const n = ages.length;
  const xs: number[] = [];
  const ys: number[] = [];
  for (let index = 0; index < n; index += 1) {
    // Benard: (i - 0.3) / (n + 0.4)
    const medianRank = (index + 1 - 0.3) / (n + 0.4);
    xs.push(Math.log(ages[index]));
    ys.push(Math.log(-Math.log(1 - medianRank)));
  }

  const meanX = xs.reduce((sum, value) => sum + value, 0) / n;
  const meanY = ys.reduce((sum, value) => sum + value, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let index = 0; index < n; index += 1) {
    sxy += (xs[index] - meanX) * (ys[index] - meanY);
    sxx += (xs[index] - meanX) ** 2;
    syy += (ys[index] - meanY) ** 2;
  }

  const beta = sxy / sxx;
  const intercept = meanY - beta * meanX;
  const eta = Math.exp(-intercept / beta);

  return {
    beta,
    eta,
    sampleSize: n,
    rSquared: syy === 0 ? 1 : (sxy * sxy) / (sxx * syy),
  };
}

/** Probability a unit survives to `age`. */
export function reliabilityAt(age: number, parameters: WeibullParameters): number {
  if (age <= 0) return 1;
  return Math.exp(-Math.pow(age / parameters.eta, parameters.beta));
}

/** Instantaneous failure rate at `age` — the quantity that decides whether age matters at all. */
export function hazardAt(age: number, parameters: WeibullParameters): number {
  if (age <= 0) return 0;
  return (parameters.beta / parameters.eta) * Math.pow(age / parameters.eta, parameters.beta - 1);
}

/** Mean life: η·Γ(1 + 1/β). Not a service interval — see the note at the top of this file. */
export function meanTimeBetweenFailures(parameters: WeibullParameters): number {
  return parameters.eta * gamma(1 + 1 / parameters.beta);
}

/** The age by which a given fraction has failed. B10 life is `lifeAtFailureFraction(0.10, …)`. */
export function lifeAtFailureFraction(fraction: number, parameters: WeibullParameters): number {
  if (!(fraction > 0 && fraction < 1)) throw new Error("The failure fraction must be between 0 and 1.");
  return parameters.eta * Math.pow(-Math.log(1 - fraction), 1 / parameters.beta);
}

export interface PreventiveIntervalInput {
  parameters: WeibullParameters;
  /** Cost of a planned replacement: part, labour, scheduled downtime. */
  plannedCost: number;
  /** Cost of a failure: the part, plus unplanned downtime, scrap and expediting. Usually far larger. */
  failureCost: number;
  /** Upper bound to search, in life units. Defaults to three times the scale. */
  horizon?: number;
}

export interface PreventiveIntervalResult {
  regime: FailureRegime;
  /** Null when preventive replacement cannot pay — which is the honest answer below β ≈ 1. */
  optimalInterval: number | null;
  costPerUnitTime: number;
  /** Cost per unit time of running to failure, for comparison. */
  runToFailureCost: number;
  savingPerUnitTime: number;
  recommendation: string;
}

/**
 * The age-replacement interval that minimises long-run cost per unit time.
 *
 * Uses the classic renewal-theory objective: expected cost per cycle divided by expected cycle
 * length, where a cycle ends either at a planned replacement or at a failure, whichever comes first.
 *
 * **It refuses to produce an interval when β ≤ 1.** With a flat or falling hazard, replacing a
 * working part cannot reduce the failure rate — the optimum is at infinity, and any finite number
 * returned would be a schedule for throwing away healthy components.
 */
export function optimalPreventiveInterval(input: PreventiveIntervalInput): PreventiveIntervalResult {
  requirePositive("plannedCost", input.plannedCost);
  requirePositive("failureCost", input.failureCost);
  const { beta, eta } = input.parameters;
  const regime = failureRegime(beta);
  const runToFailure = input.failureCost / meanTimeBetweenFailures(input.parameters);

  if (regime !== "wear_out") {
    return {
      regime,
      optimalInterval: null,
      costPerUnitTime: runToFailure,
      runToFailureCost: runToFailure,
      savingPerUnitTime: 0,
      recommendation:
        regime === "random"
          ? "Failures are age-independent, so a preventive interval replaces healthy parts for nothing. Monitor condition or run to failure."
          : "Failures fall with age, so a new part is more likely to fail than the one it replaces. Preventive replacement makes this worse — fix commissioning and quality instead.",
    };
  }

  if (input.failureCost <= input.plannedCost) {
    return {
      regime,
      optimalInterval: null,
      costPerUnitTime: runToFailure,
      runToFailureCost: runToFailure,
      savingPerUnitTime: 0,
      recommendation:
        "A failure costs no more than a planned replacement, so there is nothing to buy by acting early. Run to failure.",
    };
  }

  const horizon = input.horizon ?? eta * 3;
  const steps = 2000;
  let best: { interval: number; cost: number } | null = null;

  for (let step = 1; step <= steps; step += 1) {
    const interval = (horizon * step) / steps;
    const survival = reliabilityAt(interval, input.parameters);

    // Expected cost per cycle: planned if it survives, failure cost if not.
    const expectedCost = input.plannedCost * survival + input.failureCost * (1 - survival);
    // Expected cycle length: integral of reliability to the interval.
    const expectedLength = integrateReliability(interval, input.parameters);
    if (expectedLength <= 0) continue;

    const costRate = expectedCost / expectedLength;
    if (best === null || costRate < best.cost) best = { interval, cost: costRate };
  }

  if (best === null || best.cost >= runToFailure) {
    return {
      regime,
      optimalInterval: null,
      costPerUnitTime: runToFailure,
      runToFailureCost: runToFailure,
      savingPerUnitTime: 0,
      recommendation: "No interval beats running to failure at these costs.",
    };
  }

  return {
    regime,
    optimalInterval: best.interval,
    costPerUnitTime: best.cost,
    runToFailureCost: runToFailure,
    savingPerUnitTime: runToFailure - best.cost,
    recommendation: `Replace at ${Math.round(best.interval)} hours. Wear-out is real here, and acting early is cheaper than the failure it prevents.`,
  };
}

/** Expected cycle length — ∫₀ᵀ R(t) dt, by Simpson's rule. */
function integrateReliability(upper: number, parameters: WeibullParameters): number {
  const steps = 200;
  const h = upper / steps;
  let total = reliabilityAt(0, parameters) + reliabilityAt(upper, parameters);
  for (let index = 1; index < steps; index += 1) {
    total += reliabilityAt(index * h, parameters) * (index % 2 === 0 ? 2 : 4);
  }
  return (h / 3) * total;
}

export interface SparesForecastInput {
  parameters: WeibullParameters;
  /** How many of this machine or component are in service. */
  populationSize: number;
  /** Age of each unit now, in life units. */
  currentAges: readonly number[];
  /** How far ahead to forecast. */
  horizon: number;
  /** Probability of not running out of spares. */
  serviceLevel?: number;
}

export interface SparesForecastResult {
  /** Expected failures across the population over the horizon. */
  expectedFailures: number;
  /** Spares to hold to meet the service level, from the Poisson distribution. */
  recommendedSpares: number;
  /** Units whose conditional failure probability over the horizon exceeds 50%. */
  highRiskUnits: number;
  perUnitRisk: Array<{ age: number; failureProbability: number }>;
}

/**
 * How many spares to hold, from the ages of the units actually in service.
 *
 * Uses the **conditional** failure probability — the chance a unit that has already survived to age
 * `t` fails in the next `h` — rather than the unconditional one. For a wearing-out part these are
 * very different, and the unconditional figure badly understates risk for an old machine.
 *
 * The spares count comes from the Poisson distribution of the total expected failures, so the
 * service level means what it says rather than being a multiplier on the mean.
 */
export function forecastSpares(input: SparesForecastInput): SparesForecastResult {
  requirePositive("horizon", input.horizon);
  const serviceLevel = input.serviceLevel ?? 0.95;
  if (!(serviceLevel > 0 && serviceLevel < 1)) throw new Error("The service level must be between 0 and 1.");

  const perUnitRisk = input.currentAges.map((age) => {
    const survivalNow = reliabilityAt(age, input.parameters);
    const survivalLater = reliabilityAt(age + input.horizon, input.parameters);
    // P(fail within horizon | survived to age) = 1 − R(t+h)/R(t)
    const failureProbability = survivalNow === 0 ? 1 : 1 - survivalLater / survivalNow;
    return { age, failureProbability };
  });

  const expectedFailures = perUnitRisk.reduce((sum, unit) => sum + unit.failureProbability, 0);

  // Smallest k with Poisson CDF ≥ service level.
  let cumulative = 0;
  let term = Math.exp(-expectedFailures);
  let spares = 0;
  for (let k = 0; k < 1000; k += 1) {
    cumulative += term;
    if (cumulative >= serviceLevel) {
      spares = k;
      break;
    }
    term *= expectedFailures / (k + 1);
    spares = k + 1;
  }

  return {
    expectedFailures,
    recommendedSpares: spares,
    highRiskUnits: perUnitRisk.filter((unit) => unit.failureProbability > 0.5).length,
    perUnitRisk,
  };
}

export interface ServiceScheduleEntry {
  assetId: string;
  currentAge: number;
  /** Life units until the recommended service. Negative means it is overdue. */
  dueIn: number;
  failureProbabilityBeforeService: number;
  priority: "overdue" | "urgent" | "scheduled" | "monitor";
}

/**
 * Turn the model into a work list, ordered by what will break first.
 *
 * Priority is driven by the conditional failure probability rather than by age alone, so a machine
 * that has already outlived its interval is correctly ranked above a younger one with the same
 * nominal due date.
 */
export function buildServiceSchedule(
  assets: ReadonlyArray<{ assetId: string; currentAge: number }>,
  parameters: WeibullParameters,
  interval: number,
  lookahead: number,
): ServiceScheduleEntry[] {
  requirePositive("interval", interval);
  requirePositive("lookahead", lookahead);

  return assets
    .map((asset) => {
      const dueIn = interval - asset.currentAge;
      const survivalNow = reliabilityAt(asset.currentAge, parameters);
      const horizon = Math.max(Math.min(dueIn, lookahead), 0);
      const survivalLater = reliabilityAt(asset.currentAge + horizon, parameters);
      const failureProbability = survivalNow === 0 ? 1 : 1 - survivalLater / survivalNow;

      const priority: ServiceScheduleEntry["priority"] =
        dueIn <= 0 ? "overdue" : failureProbability > 0.1 ? "urgent" : dueIn <= lookahead ? "scheduled" : "monitor";

      return { assetId: asset.assetId, currentAge: asset.currentAge, dueIn, failureProbabilityBeforeService: failureProbability, priority };
    })
    .sort((a, b) => a.dueIn - b.dueIn);
}
