/**
 * What a purchase actually costs, from the invoice to the shop floor.
 *
 * The invoice price is rarely more than two thirds of it. The rest is freight, insurance, duty
 * charged on a value that is itself freight-inclusive, clearing charges, finance cost over the time
 * capital is in transit, and the part everyone forgets — tax that is *recoverable* and therefore
 * must not sit in the cost of the item.
 *
 * Two accounting points this gets right, because getting them wrong misstates both margin and cash:
 *
 *   1. **Recoverable tax is not cost.** Indian IGST on imports is creditable against output GST, so
 *      it belongs in working capital, not in inventory value. Capitalising it inflates cost of goods
 *      sold and understates gross margin. It is still cash out of the door for the weeks until the
 *      credit is used, so it is reported separately rather than dropped.
 *   2. **Duty compounds.** Basic customs duty is charged on the CIF value — goods plus insurance
 *      plus freight — and the social welfare surcharge is charged on the duty, and IGST is charged
 *      on all of it together. Applying a headline rate to the invoice value alone understates the
 *      true cost, and the gap widens with freight.
 *
 * The duty model defaults to the Indian structure because that is what the counterparty identifiers
 * in this system describe; every rate is a parameter, so another regime is a different set of
 * numbers rather than a different function.
 */

export interface LandedCostInput {
  /** Units on this order. */
  quantity: number;
  /** Invoice price per unit, in the supplier's currency. */
  unitPriceForeign: number;
  /** Units of domestic currency per unit of foreign currency. Use 1 for a domestic purchase. */
  exchangeRate: number;
  /** Total freight for the shipment, domestic currency. */
  freight: number;
  /** Total insurance for the shipment, domestic currency. */
  insurance: number;
  /** Basic customs duty, as a fraction of the CIF value. */
  basicDutyRate: number;
  /** Surcharge charged on the duty itself, not on the goods. India: 0.10. */
  socialWelfareSurchargeRate?: number;
  /** IGST or equivalent import tax, as a fraction of (CIF + duty + surcharge). */
  importTaxRate?: number;
  /** True when the import tax can be credited against output tax. */
  importTaxRecoverable?: boolean;
  /** Customs broker, port handling, inland haulage: domestic currency, whole shipment. */
  clearingAndHandling?: number;
  /** Annual cost of capital, for the money tied up while goods are in transit. */
  costOfCapitalPerYear?: number;
  /** Days from payment to availability, for the finance cost of transit. */
  transitDays?: number;
}

export interface LandedCostResult {
  /** Goods value in domestic currency, before anything is added. */
  goodsValue: number;
  /** Cost, insurance and freight — the value duty is assessed on. */
  cifValue: number;
  basicDuty: number;
  socialWelfareSurcharge: number;
  /** Charged on CIF plus duty plus surcharge. */
  importTax: number;
  /** Import tax that will be credited back: cash out now, not a cost. */
  recoverableTax: number;
  /** Import tax that will not be credited, and so is part of the cost. */
  irrecoverableTax: number;
  clearingAndHandling: number;
  /** Capital cost of the money in transit. */
  financeCost: number;
  /** What the goods should be valued at in inventory. */
  totalLandedCost: number;
  landedCostPerUnit: number;
  /** Cash required at import, including tax that will later be credited. */
  cashOutlay: number;
  /** Landed cost over invoice value — the number people are surprised by. */
  upliftOverInvoice: number;
  breakdown: Array<{ component: string; amount: number; shareOfLanded: number }>;
}

function nonNegative(label: string, value: number): number {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${label} must be zero or more (received ${value}).`);
  return value;
}

/**
 * Compute landed cost, keeping recoverable tax out of inventory value and reporting the cash
 * outlay beside it.
 */
export function landedCost(input: LandedCostInput): LandedCostResult {
  if (!Number.isFinite(input.quantity) || input.quantity <= 0) {
    throw new Error(`quantity must be a positive number (received ${input.quantity}).`);
  }
  nonNegative("unitPriceForeign", input.unitPriceForeign);
  if (!Number.isFinite(input.exchangeRate) || input.exchangeRate <= 0) {
    throw new Error(`exchangeRate must be positive (received ${input.exchangeRate}).`);
  }

  const freight = nonNegative("freight", input.freight);
  const insurance = nonNegative("insurance", input.insurance);
  const clearing = nonNegative("clearingAndHandling", input.clearingAndHandling ?? 0);

  const goodsValue = input.quantity * input.unitPriceForeign * input.exchangeRate;
  const cifValue = goodsValue + freight + insurance;

  const basicDuty = cifValue * nonNegative("basicDutyRate", input.basicDutyRate);
  const socialWelfareSurcharge = basicDuty * nonNegative(
    "socialWelfareSurchargeRate",
    input.socialWelfareSurchargeRate ?? 0,
  );

  // Import tax sits on everything that came before it, duty and surcharge included.
  const importTaxBase = cifValue + basicDuty + socialWelfareSurcharge;
  const importTax = importTaxBase * nonNegative("importTaxRate", input.importTaxRate ?? 0);
  const recoverable = (input.importTaxRecoverable ?? true) ? importTax : 0;
  const irrecoverable = importTax - recoverable;

  // Capital is committed for the transit, so the time value of that money is part of the cost.
  const transitDays = nonNegative("transitDays", input.transitDays ?? 0);
  const costOfCapital = nonNegative("costOfCapitalPerYear", input.costOfCapitalPerYear ?? 0);
  const financeCost = (goodsValue + freight + insurance) * costOfCapital * (transitDays / 365);

  const totalLandedCost =
    goodsValue + freight + insurance + basicDuty + socialWelfareSurcharge + irrecoverable + clearing + financeCost;

  const components = [
    { component: "Goods", amount: goodsValue },
    { component: "Freight", amount: freight },
    { component: "Insurance", amount: insurance },
    { component: "Basic customs duty", amount: basicDuty },
    { component: "Social welfare surcharge", amount: socialWelfareSurcharge },
    { component: "Irrecoverable tax", amount: irrecoverable },
    { component: "Clearing and handling", amount: clearing },
    { component: "Finance cost in transit", amount: financeCost },
  ];

  return {
    goodsValue,
    cifValue,
    basicDuty,
    socialWelfareSurcharge,
    importTax,
    recoverableTax: recoverable,
    irrecoverableTax: irrecoverable,
    clearingAndHandling: clearing,
    financeCost,
    totalLandedCost,
    landedCostPerUnit: totalLandedCost / input.quantity,
    // Recoverable tax is cash now even though it is not cost.
    cashOutlay: totalLandedCost + recoverable,
    upliftOverInvoice: goodsValue === 0 ? 0 : totalLandedCost / goodsValue - 1,
    breakdown: components
      .filter((entry) => entry.amount > 0)
      .map((entry) => ({ ...entry, shareOfLanded: entry.amount / totalLandedCost })),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Transit time
// ---------------------------------------------------------------------------------------------------------------------

export interface TransitLeg {
  description: string;
  days: number;
  /** Standard deviation of this leg, if known. Variability compounds across legs. */
  stdDevDays?: number;
}

export interface TransitEstimate {
  totalDays: number;
  /** Combined standard deviation, assuming legs vary independently. */
  stdDevDays: number;
  /** Days by which the shipment arrives with the given confidence. */
  p95Days: number;
  arrivalDate: Date;
  /** The 95th-percentile arrival: the date a plan should actually be built on. */
  p95ArrivalDate: Date;
  legs: TransitLeg[];
}

/**
 * Total transit time across legs, with the variability carried through.
 *
 * Legs are added in variance, not in standard deviation, so five uncertain legs are less uncertain
 * in total than their worst case suggests. Planning to the mean guarantees being late about half the
 * time, which is why the 95th percentile is reported alongside it.
 */
export function transitTime(legs: readonly TransitLeg[], departure: Date = new Date()): TransitEstimate {
  if (legs.length === 0) throw new Error("At least one transit leg is required.");

  const totalDays = legs.reduce((sum, leg) => sum + nonNegative(`${leg.description} days`, leg.days), 0);
  const variance = legs.reduce((sum, leg) => sum + (leg.stdDevDays ?? 0) ** 2, 0);
  const stdDevDays = Math.sqrt(variance);
  // 1.645 is the one-sided 95th percentile of the standard normal.
  const p95Days = totalDays + 1.645 * stdDevDays;

  return {
    totalDays,
    stdDevDays,
    p95Days,
    arrivalDate: new Date(departure.getTime() + totalDays * 86_400_000),
    p95ArrivalDate: new Date(departure.getTime() + p95Days * 86_400_000),
    legs: [...legs],
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Working capital
// ---------------------------------------------------------------------------------------------------------------------

export interface WorkingCapitalInput {
  /** Days stock sits before being consumed or sold. */
  daysInventoryOutstanding: number;
  /** Days customers take to pay. */
  daysSalesOutstanding: number;
  /** Days taken to pay suppliers. */
  daysPayableOutstanding: number;
  annualCostOfGoods: number;
  costOfCapitalPerYear: number;
}

export interface WorkingCapitalResult {
  /** Days between paying for goods and being paid for them. Negative is free financing. */
  cashConversionCycleDays: number;
  /** Capital permanently tied up by that cycle. */
  workingCapitalRequired: number;
  /** Annual cost of financing it. */
  annualFinancingCost: number;
}

/**
 * The cash conversion cycle: DIO + DSO − DPO.
 *
 * Procurement decisions are usually argued on unit price while they move this number far more. Ten
 * days of extra stock on a large book costs real financing, and extending supplier terms by ten days
 * is worth exactly as much — a point the purchase price never shows.
 */
export function workingCapital(input: WorkingCapitalInput): WorkingCapitalResult {
  const cycle =
    nonNegative("daysInventoryOutstanding", input.daysInventoryOutstanding) +
    nonNegative("daysSalesOutstanding", input.daysSalesOutstanding) -
    nonNegative("daysPayableOutstanding", input.daysPayableOutstanding);

  const dailyCost = nonNegative("annualCostOfGoods", input.annualCostOfGoods) / 365;
  const required = cycle * dailyCost;

  return {
    cashConversionCycleDays: cycle,
    workingCapitalRequired: required,
    annualFinancingCost: required * nonNegative("costOfCapitalPerYear", input.costOfCapitalPerYear),
  };
}
