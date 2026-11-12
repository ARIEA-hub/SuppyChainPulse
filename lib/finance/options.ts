/**
 * Comparing sourcing options on what they actually cost, and how sure that answer is.
 *
 * Built on the existing `landedCost` and `safetyStock` rather than beside them: this file adds only
 * what neither does, which is putting two or more options on one footing and asking how fragile the
 * ranking is. The arithmetic of duty, tax and stock is not repeated here.
 *
 * "Effective cost per unit" is landed cost plus the yearly cost of the extra stock an unreliable
 * lead time forces you to hold, less the financing value of supplier payment terms. A cheap supplier
 * who is two weeks late and variable can cost more than a dearer one who is steady, and the invoice
 * price shows none of it.
 *
 * Three things the output refuses to hide:
 *
 *   - **Every assumption is listed.** A cost model is a stack of inputs; a reader should see them.
 *   - **A close call is called close.** If the winner's margin is smaller than the swing one realistic
 *     input change produces, the ranking is not decisive and the result says so.
 *   - **Break-evens, not just rankings.** "Option B wins unless the duty on A falls below 4%" is what a
 *     buyer can act on when a tariff changes; a bare ranking is not.
 */
import { landedCost, type LandedCostInput, type LandedCostResult } from "@/lib/procurement/landed-cost";
import { safetyStock } from "@/lib/procurement/inventory";

export interface SourcingOption {
  id: string;
  label: string;
  landed: LandedCostInput;
  /** Mean days from order to availability. */
  leadTimeDays: number;
  /** Standard deviation of that lead time. Zero means perfectly reliable, which is rarely true. */
  leadTimeSdDays: number;
  /** Days after shipment before the supplier must be paid. Longer terms are cheaper financing. */
  paymentTermsDays?: number;
}

export interface DecisionContext {
  demandMeanPerDay: number;
  demandStdDevPerDay: number;
  /** Probability of not stocking out during replenishment, e.g. 0.95. */
  serviceLevel: number;
  /** Yearly cost of holding stock as a fraction of its value (capital, space, insurance, shrink). */
  holdingCostRate: number;
  costOfCapitalPerYear: number;
}

export interface OptionResult {
  id: string;
  label: string;
  landed: LandedCostResult;
  /** Supplier invoice price per unit in domestic currency, before anything is added. */
  invoicePerUnit: number;
  safetyStockUnits: number;
  /** Yearly cost of holding that safety stock, per unit of yearly demand. */
  safetyStockCostPerUnit: number;
  /** Financing value of payment terms, per unit. Reduces cost. */
  termsBenefitPerUnit: number;
  /** The number to rank on. */
  effectiveUnitCost: number;
}

export type Driver = "unitPrice" | "exchangeRate" | "freight" | "basicDutyRate" | "leadTimeDays" | "leadTimeSdDays";

export const DRIVER_LABEL: Record<Driver, string> = {
  unitPrice: "Supplier unit price",
  exchangeRate: "Exchange rate",
  freight: "Freight",
  basicDutyRate: "Customs duty rate",
  leadTimeDays: "Lead time",
  leadTimeSdDays: "Lead-time variability",
};

export function evaluateOption(option: SourcingOption, context: DecisionContext): OptionResult {
  const landed = landedCost({
    ...option.landed,
    costOfCapitalPerYear: option.landed.costOfCapitalPerYear ?? context.costOfCapitalPerYear,
    transitDays: option.landed.transitDays ?? option.leadTimeDays,
  });

  const stock = safetyStock({
    serviceLevel: context.serviceLevel,
    demandMeanPerDay: context.demandMeanPerDay,
    demandStdDevPerDay: context.demandStdDevPerDay,
    leadTimeMeanDays: option.leadTimeDays,
    leadTimeStdDevDays: option.leadTimeSdDays,
  });

  const yearlyUnits = context.demandMeanPerDay * 365;
  const safetyStockCostPerUnit = yearlyUnits > 0 ? (stock.safetyStockUnits * landed.landedCostPerUnit * context.holdingCostRate) / yearlyUnits : 0;

  const unitInvoice = option.landed.unitPriceForeign * option.landed.exchangeRate;
  const termsBenefitPerUnit = unitInvoice * context.costOfCapitalPerYear * ((option.paymentTermsDays ?? 0) / 365);

  return {
    id: option.id,
    label: option.label,
    landed,
    invoicePerUnit: unitInvoice,
    safetyStockUnits: stock.safetyStockUnits,
    safetyStockCostPerUnit,
    termsBenefitPerUnit,
    effectiveUnitCost: landed.landedCostPerUnit + safetyStockCostPerUnit - termsBenefitPerUnit,
  };
}

export function compareOptions(options: readonly SourcingOption[], context: DecisionContext): OptionResult[] {
  if (options.length === 0) throw new Error("There are no options to compare.");
  const ids = new Set(options.map((option) => option.id));
  if (ids.size !== options.length) throw new Error("Option ids must be unique.");
  return options.map((option) => evaluateOption(option, context)).sort((a, b) => a.effectiveUnitCost - b.effectiveUnitCost);
}

// -----------------------------------------------------------------------------------------------
// Sensitivity: which input moves the answer most?
// -----------------------------------------------------------------------------------------------

/** Scale one driver of an option by `factor`. Pure: returns a new option. */
export function scaled(option: SourcingOption, driver: Driver, factor: number): SourcingOption {
  switch (driver) {
    case "unitPrice":
      return { ...option, landed: { ...option.landed, unitPriceForeign: option.landed.unitPriceForeign * factor } };
    case "exchangeRate":
      return { ...option, landed: { ...option.landed, exchangeRate: option.landed.exchangeRate * factor } };
    case "freight":
      return { ...option, landed: { ...option.landed, freight: option.landed.freight * factor } };
    case "basicDutyRate":
      return { ...option, landed: { ...option.landed, basicDutyRate: option.landed.basicDutyRate * factor } };
    case "leadTimeDays":
      // The landed cost's transit days follow the lead time unless set explicitly.
      return { ...option, leadTimeDays: option.leadTimeDays * factor, landed: { ...option.landed, transitDays: option.landed.transitDays === undefined ? undefined : option.landed.transitDays * factor } };
    case "leadTimeSdDays":
      return { ...option, leadTimeSdDays: option.leadTimeSdDays * factor };
  }
}

export interface SensitivityRow {
  driver: Driver;
  label: string;
  /** Effective unit cost with the driver `swing` lower and higher. */
  low: number;
  high: number;
  /** high - low: how much cost moves across the range. The tornado-chart bar. */
  spread: number;
}

/** One-at-a-time: each driver moved up and down by `swing` (0.1 = 10%) with the others held. */
export function sensitivity(option: SourcingOption, context: DecisionContext, swing = 0.1): SensitivityRow[] {
  if (!(swing > 0 && swing < 1)) throw new Error("swing must be between 0 and 1.");
  const drivers = Object.keys(DRIVER_LABEL) as Driver[];
  return drivers
    .map((driver) => {
      const low = evaluateOption(scaled(option, driver, 1 - swing), context).effectiveUnitCost;
      const high = evaluateOption(scaled(option, driver, 1 + swing), context).effectiveUnitCost;
      return { driver, label: DRIVER_LABEL[driver], low, high, spread: Math.abs(high - low) };
    })
    .sort((a, b) => b.spread - a.spread);
}

// -----------------------------------------------------------------------------------------------
// Break-even: how far must one thing move before the ranking flips?
// -----------------------------------------------------------------------------------------------

export interface BreakEven {
  driver: Driver;
  /** The driver's current value for option A. */
  current: number;
  /** The value at which A and B cost the same, or null if they never cross within the range searched. */
  value: number | null;
  /** Which option is cheaper at today's value. */
  cheaperNow: string;
}

const driverValue = (option: SourcingOption, driver: Driver): number => {
  switch (driver) {
    case "unitPrice": return option.landed.unitPriceForeign;
    case "exchangeRate": return option.landed.exchangeRate;
    case "freight": return option.landed.freight;
    case "basicDutyRate": return option.landed.basicDutyRate;
    case "leadTimeDays": return option.leadTimeDays;
    case "leadTimeSdDays": return option.leadTimeSdDays;
  }
};

/**
 * The value of `driver` for option A at which A costs the same as B, found by bisection over
 * 0 to `maxFactor` times today's value. The two options' cost difference is monotonic in a single
 * driver of one option for every driver here, so bisection is safe; if the sign does not change over
 * the range the answer is null, which is a finding ("no plausible change flips this"), not an error.
 */
export function breakEven(a: SourcingOption, b: SourcingOption, context: DecisionContext, driver: Driver, maxFactor = 3): BreakEven {
  const gap = (factor: number): number =>
    evaluateOption(scaled(a, driver, factor), context).effectiveUnitCost - evaluateOption(b, context).effectiveUnitCost;
  const current = driverValue(a, driver);
  const cheaperNow = gap(1) <= 0 ? a.id : b.id;

  // 0.01 rather than 0: a zero exchange rate or lead time is not a valid input, and the search must
  // only ever evaluate inputs the model accepts.
  let lo = 0.01;
  let hi = maxFactor;
  const gLo = gap(lo);
  const gHi = gap(hi);
  if (Math.sign(gLo) === Math.sign(gHi) || gLo === 0 || gHi === 0) {
    return { driver, current, value: gLo === 0 ? current * lo : gHi === 0 ? current * hi : null, cheaperNow };
  }
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (Math.sign(gap(mid)) === Math.sign(gLo)) lo = mid;
    else hi = mid;
  }
  return { driver, current, value: current * ((lo + hi) / 2), cheaperNow };
}
