/**
 * Ordering, holding and coverage — the arithmetic behind "how much, how often, and how long will it
 * last".
 *
 * Every function here is pure and takes explicit units, because the expensive mistakes in inventory
 * maths are unit mistakes: a daily demand multiplied by an annual holding rate looks perfectly
 * plausible and is wrong by a factor of 365. Parameter names carry their units for that reason.
 *
 * Three decisions worth stating:
 *
 *   1. **Safety stock accounts for variability in lead time as well as demand.** The textbook
 *      `z × σ_demand × √L` silently assumes suppliers are never late, which is exactly the
 *      assumption that fails in the disruptions this system exists to watch. The full form below
 *      includes lead-time variance, and with a volatile supplier that term dominates.
 *   2. **The service level is converted with a real inverse normal**, not a lookup table of three
 *      values. A 97.5% target and a 99% target differ by a third more safety stock; rounding the
 *      z-score quietly spends or starves working capital.
 *   3. **Nothing is annualised behind your back.** Holding cost is a rate per year on the value of
 *      stock; demand is per day. Both are named as such.
 */

/** Guard: inventory inputs are physical quantities, and a negative one is a bug, not a scenario. */
function requirePositive(label: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive, finite number (received ${value}).`);
  }
}

function requireNonNegative(label: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be zero or more (received ${value}).`);
  }
}

/**
 * Inverse of the standard normal CDF — Acklam's rational approximation, accurate to about 1.15e-9
 * in relative terms across the whole range. Far more than a service level needs, and enough that no
 * one has to argue about rounding a z-score.
 *
 * Deliberately NOT refined with a Newton or Halley step against `normalCdf` below: that CDF uses the
 * Abramowitz and Stegun series, which is only good to ~1.5e-7, so "refining" with it makes the
 * answer worse by two orders of magnitude. A correction is only a correction if the thing correcting
 * is more accurate than the thing corrected.
 */
export function inverseNormalCdf(probability: number): number {
  if (!(probability > 0 && probability < 1)) {
    throw new Error(`A service level must be strictly between 0 and 1 (received ${probability}).`);
  }

  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];

  const lower = 0.02425;
  const upper = 1 - lower;
  let x: number;

  if (probability < lower) {
    const q = Math.sqrt(-2 * Math.log(probability));
    x = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  } else if (probability <= upper) {
    const q = probability - 0.5;
    const r = q * q;
    x = (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - probability));
    x = -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }

  return x;
}

/** Standard normal CDF via the error function, used to refine and to report achieved service. */
export function normalCdf(x: number): number {
  return 0.5 * (1 + erf(x / Math.SQRT2));
}

/** Abramowitz and Stegun 7.1.26 — about 1.5e-7, ample for reporting a service level. */
function erf(x: number): number {
  const sign = Math.sign(x);
  const absolute = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * absolute);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-absolute * absolute);
  return sign * y;
}

// ---------------------------------------------------------------------------------------------------------------------
// Economic order quantity
// ---------------------------------------------------------------------------------------------------------------------

export interface EoqInput {
  /** Units expected to be consumed over a year. */
  annualDemandUnits: number;
  /** What it costs to raise and receive one order, regardless of size: admin, inspection, setup. */
  orderingCostPerOrder: number;
  /** Delivered cost of one unit — use the landed cost, not the invoice price. */
  unitCost: number;
  /** Annual cost of holding one unit's worth of value, as a fraction: 0.22 means 22% a year. */
  holdingCostRatePerYear: number;
  /** Optional: a supplier minimum or pack size the order must respect. */
  minimumOrderUnits?: number;
}

export interface EoqResult {
  /** The unrounded optimum, for reference. */
  economicOrderQuantity: number;
  /** What to actually order, after any minimum or pack constraint. */
  recommendedOrderUnits: number;
  ordersPerYear: number;
  /** Days between orders at this quantity. */
  cycleDays: number;
  annualOrderingCost: number;
  annualHoldingCost: number;
  annualPurchaseCost: number;
  /** Purchase + ordering + holding. The number to compare between options. */
  totalAnnualCost: number;
  /** How much worse the recommendation is than the unconstrained optimum, in currency a year. */
  constraintPenalty: number;
}

/**
 * Wilson's EOQ: the quantity where the cost of ordering more often exactly balances the cost of
 * holding more stock.
 *
 * The curve is famously flat near the optimum, so a quantity 20% away costs only about 2% more.
 * That is why `constraintPenalty` is reported: it usually shows that respecting a supplier's pack
 * size is nearly free, which is worth knowing before negotiating over it.
 */
export function economicOrderQuantity(input: EoqInput): EoqResult {
  requirePositive("annualDemandUnits", input.annualDemandUnits);
  requirePositive("orderingCostPerOrder", input.orderingCostPerOrder);
  requirePositive("unitCost", input.unitCost);
  requirePositive("holdingCostRatePerYear", input.holdingCostRatePerYear);

  const holdingCostPerUnitPerYear = input.unitCost * input.holdingCostRatePerYear;
  const eoq = Math.sqrt((2 * input.annualDemandUnits * input.orderingCostPerOrder) / holdingCostPerUnitPerYear);

  const recommended = Math.max(eoq, input.minimumOrderUnits ?? 0);
  const costAt = (quantity: number) =>
    (input.annualDemandUnits / quantity) * input.orderingCostPerOrder + (quantity / 2) * holdingCostPerUnitPerYear;

  const ordersPerYear = input.annualDemandUnits / recommended;
  const annualOrderingCost = ordersPerYear * input.orderingCostPerOrder;
  const annualHoldingCost = (recommended / 2) * holdingCostPerUnitPerYear;
  const annualPurchaseCost = input.annualDemandUnits * input.unitCost;

  return {
    economicOrderQuantity: eoq,
    recommendedOrderUnits: recommended,
    ordersPerYear,
    cycleDays: 365 / ordersPerYear,
    annualOrderingCost,
    annualHoldingCost,
    annualPurchaseCost,
    totalAnnualCost: annualPurchaseCost + annualOrderingCost + annualHoldingCost,
    constraintPenalty: costAt(recommended) - costAt(eoq),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Safety stock and reorder point
// ---------------------------------------------------------------------------------------------------------------------

export interface SafetyStockInput {
  /** Probability of not running out during a replenishment cycle, e.g. 0.95. */
  serviceLevel: number;
  demandMeanPerDay: number;
  /** Standard deviation of daily demand. Zero means perfectly steady consumption. */
  demandStdDevPerDay: number;
  leadTimeMeanDays: number;
  /** Standard deviation of lead time in days. The term most often wrongly set to zero. */
  leadTimeStdDevDays: number;
}

export interface SafetyStockResult {
  zScore: number;
  safetyStockUnits: number;
  /** Expected consumption while waiting for a replenishment. */
  leadTimeDemandUnits: number;
  reorderPointUnits: number;
  /** Combined standard deviation of demand over the lead time. */
  sigmaLeadTimeDemand: number;
  /** Share of the variance that comes from the supplier being unpredictable rather than demand. */
  leadTimeVarianceShare: number;
}

/**
 * Safety stock for a target service level, with both sources of uncertainty:
 *
 *   σ_LTD = √( L·σ_d² + d²·σ_L² )
 *
 * The second term is lead-time variability multiplied by the *square* of average demand, so for a
 * fast-moving part even a day of supplier inconsistency swamps demand noise. `leadTimeVarianceShare`
 * surfaces that, because the fix differs: demand noise needs stock, supplier noise needs a better
 * supplier or a second source.
 */
export function safetyStock(input: SafetyStockInput): SafetyStockResult {
  requirePositive("demandMeanPerDay", input.demandMeanPerDay);
  requirePositive("leadTimeMeanDays", input.leadTimeMeanDays);
  requireNonNegative("demandStdDevPerDay", input.demandStdDevPerDay);
  requireNonNegative("leadTimeStdDevDays", input.leadTimeStdDevDays);

  const zScore = inverseNormalCdf(input.serviceLevel);
  const demandVarianceTerm = input.leadTimeMeanDays * input.demandStdDevPerDay ** 2;
  const leadTimeVarianceTerm = input.demandMeanPerDay ** 2 * input.leadTimeStdDevDays ** 2;
  const sigmaLeadTimeDemand = Math.sqrt(demandVarianceTerm + leadTimeVarianceTerm);

  const safetyStockUnits = zScore * sigmaLeadTimeDemand;
  const leadTimeDemandUnits = input.demandMeanPerDay * input.leadTimeMeanDays;
  const totalVariance = demandVarianceTerm + leadTimeVarianceTerm;

  return {
    zScore,
    safetyStockUnits,
    leadTimeDemandUnits,
    reorderPointUnits: leadTimeDemandUnits + safetyStockUnits,
    sigmaLeadTimeDemand,
    leadTimeVarianceShare: totalVariance === 0 ? 0 : leadTimeVarianceTerm / totalVariance,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Coverage — "how long will it last"
// ---------------------------------------------------------------------------------------------------------------------

export interface CoverageInput {
  onHandUnits: number;
  /** Already ordered and not yet received. */
  onOrderUnits?: number;
  demandMeanPerDay: number;
  leadTimeMeanDays: number;
  reorderPointUnits?: number;
}

export interface CoverageResult {
  /** Days until stock on hand runs out at average demand. */
  daysOfCoverage: number;
  /** Including what is already on order. */
  daysOfCoverageWithOnOrder: number;
  stockOutDate: Date;
  /** True when coverage is already below the lead time: a shortage is now unavoidable. */
  belowLeadTime: boolean;
  /** True when the reorder point has been reached and an order should already exist. */
  reorderNow: boolean;
  /** Days left before the reorder point is hit; negative means it has passed. */
  daysUntilReorder: number | null;
}

/**
 * How long current stock lasts, and whether it is already too late to avoid a shortage.
 *
 * `belowLeadTime` is the flag that matters operationally: once coverage is shorter than the lead
 * time, no amount of ordering today prevents the stock-out — the only remaining levers are
 * expediting, a second source, or rationing.
 */
export function inventoryCoverage(input: CoverageInput, asOf: Date = new Date()): CoverageResult {
  requirePositive("demandMeanPerDay", input.demandMeanPerDay);
  requireNonNegative("onHandUnits", input.onHandUnits);
  requirePositive("leadTimeMeanDays", input.leadTimeMeanDays);

  const onOrder = input.onOrderUnits ?? 0;
  const daysOfCoverage = input.onHandUnits / input.demandMeanPerDay;
  const daysOfCoverageWithOnOrder = (input.onHandUnits + onOrder) / input.demandMeanPerDay;

  const reorderPoint = input.reorderPointUnits;
  const daysUntilReorder =
    reorderPoint === undefined ? null : (input.onHandUnits - reorderPoint) / input.demandMeanPerDay;

  return {
    daysOfCoverage,
    daysOfCoverageWithOnOrder,
    stockOutDate: new Date(asOf.getTime() + daysOfCoverage * 86_400_000),
    belowLeadTime: daysOfCoverage < input.leadTimeMeanDays,
    reorderNow: reorderPoint !== undefined && input.onHandUnits + onOrder <= reorderPoint,
    daysUntilReorder,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Quantity discounts
// ---------------------------------------------------------------------------------------------------------------------

export interface PriceBreak {
  /** Order at least this many units to get this price. */
  minimumUnits: number;
  unitCost: number;
}

export interface PriceBreakOption {
  minimumUnits: number;
  unitCost: number;
  orderUnits: number;
  totalAnnualCost: number;
  feasible: boolean;
}

export interface PriceBreakResult {
  options: PriceBreakOption[];
  best: PriceBreakOption;
  /** Saving against the cheapest option at the base (smallest-quantity) price. */
  savingVersusBase: number;
}

/**
 * Evaluate quantity discounts properly: for each price tier, take the EOQ at that price, raise it to
 * the tier minimum if the EOQ falls short, and compare total annual cost including purchase.
 *
 * Comparing unit prices alone is the common error — a 4% discount that triples average stock can
 * easily cost more than it saves once holding cost is counted, and this shows that explicitly.
 */
export function evaluatePriceBreaks(
  input: Omit<EoqInput, "unitCost" | "minimumOrderUnits">,
  breaks: readonly PriceBreak[],
): PriceBreakResult {
  if (breaks.length === 0) throw new Error("At least one price break is required.");

  const options = [...breaks]
    .sort((a, b) => a.minimumUnits - b.minimumUnits)
    .map((tier) => {
      const unconstrained = economicOrderQuantity({ ...input, unitCost: tier.unitCost });
      // If the EOQ is below the tier's minimum, buying at this price means ordering the minimum.
      const orderUnits = Math.max(unconstrained.economicOrderQuantity, tier.minimumUnits);
      const evaluated = economicOrderQuantity({
        ...input,
        unitCost: tier.unitCost,
        minimumOrderUnits: orderUnits,
      });
      return {
        minimumUnits: tier.minimumUnits,
        unitCost: tier.unitCost,
        orderUnits,
        totalAnnualCost: evaluated.totalAnnualCost,
        feasible: true,
      };
    });

  const best = options.reduce((cheapest, option) =>
    option.totalAnnualCost < cheapest.totalAnnualCost ? option : cheapest,
  );

  return { options, best, savingVersusBase: options[0].totalAnnualCost - best.totalAnnualCost };
}
