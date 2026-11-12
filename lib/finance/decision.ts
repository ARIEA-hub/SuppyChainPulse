/**
 * The decision on one page: which option, at what cost, how sure, what would change it, and the cash
 * it needs. Deterministic text from the numbers in `options.ts`; nothing is estimated here.
 */
import {
  DRIVER_LABEL,
  breakEven,
  compareOptions,
  sensitivity,
  type BreakEven,
  type DecisionContext,
  type Driver,
  type OptionResult,
  type SensitivityRow,
  type SourcingOption,
} from "@/lib/finance/options";

// -----------------------------------------------------------------------------------------------
// Cash timeline
// -----------------------------------------------------------------------------------------------

export interface CashEvent {
  /** Days from the shipment leaving. */
  day: number;
  label: string;
  /** Negative = cash out. */
  amount: number;
  cumulative: number;
}

/** Days after import before recoverable tax is credited back. A planning assumption, stated as one. */
export const DEFAULT_TAX_CREDIT_LAG_DAYS = 45;

/**
 * When cash actually leaves and returns for one order. The cost of an import is not one number at one
 * time: goods are paid on terms, duty and tax at the border, and recoverable tax comes back weeks
 * later. The peak negative balance is the cash the business must have available, which is more than
 * the landed cost whenever tax is recoverable.
 */
export function cashTimeline(option: SourcingOption, result: OptionResult, taxCreditLagDays = DEFAULT_TAX_CREDIT_LAG_DAYS): { events: CashEvent[]; peakCash: number } {
  const l = result.landed;
  const arrival = option.leadTimeDays;
  const raw: Array<Omit<CashEvent, "cumulative">> = [
    { day: option.paymentTermsDays ?? 0, label: "Pay supplier (goods)", amount: -l.goodsValue },
    { day: 0, label: "Pay freight and insurance", amount: -(l.cifValue - l.goodsValue) },
    { day: arrival, label: "Pay duty, surcharge and import tax", amount: -(l.basicDuty + l.socialWelfareSurcharge + l.importTax) },
    { day: arrival, label: "Pay clearing and handling", amount: -l.clearingAndHandling },
  ];
  if (l.recoverableTax > 0) raw.push({ day: arrival + taxCreditLagDays, label: "Recoverable tax credited back", amount: l.recoverableTax });

  const events = raw
    .filter((event) => event.amount !== 0)
    .sort((a, b) => a.day - b.day)
    .reduce<CashEvent[]>((acc, event) => [...acc, { ...event, cumulative: (acc.at(-1)?.cumulative ?? 0) + event.amount }], []);
  return { events, peakCash: Math.min(0, ...events.map((event) => event.cumulative)) };
}

// -----------------------------------------------------------------------------------------------
// The decision
// -----------------------------------------------------------------------------------------------

export interface Decision {
  results: OptionResult[];
  winner: OptionResult;
  runnerUp: OptionResult | null;
  /** Runner-up minus winner, per unit. */
  margin: number | null;
  sensitivity: SensitivityRow[];
  /** Largest cost swing from one realistic input change on the winner. */
  largestSwing: number;
  /** True when that swing is bigger than the margin: the ranking could flip on one input. */
  closeCall: boolean;
  breakEvens: BreakEven[];
  cash: { events: CashEvent[]; peakCash: number };
}

export const BREAK_EVEN_DRIVERS: Driver[] = ["unitPrice", "basicDutyRate", "exchangeRate", "freight", "leadTimeDays"];

export function decide(options: readonly SourcingOption[], context: DecisionContext, swing = 0.1): Decision {
  const results = compareOptions(options, context);
  const winner = results[0];
  const runnerUp = results[1] ?? null;
  const byId = new Map(options.map((option) => [option.id, option]));
  const winnerOption = byId.get(winner.id)!;

  const rows = sensitivity(winnerOption, context, swing);
  const margin = runnerUp === null ? null : runnerUp.effectiveUnitCost - winner.effectiveUnitCost;
  const runnerUpOption = runnerUp === null ? null : byId.get(runnerUp.id)!;

  // Either option's inputs can flip the ranking, so the swing that matters is the larger of the two.
  const largestSwing = Math.max(rows[0]?.spread ?? 0, runnerUpOption === null ? 0 : (sensitivity(runnerUpOption, context, swing)[0]?.spread ?? 0));

  // What the *runner-up* would need: a duty cut, a lower price. Scaling the winner's own inputs asks
  // the less useful question, and for a zero-duty winner a zero duty has no break-even at all.
  const breakEvens = runnerUpOption === null ? [] : BREAK_EVEN_DRIVERS.map((driver) => breakEven(runnerUpOption, winnerOption, context, driver));

  return {
    results,
    winner,
    runnerUp,
    margin,
    sensitivity: rows,
    largestSwing,
    closeCall: margin !== null && margin < largestSwing,
    breakEvens,
    cash: cashTimeline(winnerOption, winner),
  };
}

// -----------------------------------------------------------------------------------------------
// One page
// -----------------------------------------------------------------------------------------------

const money = (value: number, currency: string): string => `${currency} ${value.toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`;
const whole = (value: number, currency: string): string => `${currency} ${Math.round(value).toLocaleString("en-US")}`;
const pct = (value: number): string => `${(value * 100).toFixed(1)}%`;

export function renderDecisionMarkdown(
  title: string,
  options: readonly SourcingOption[],
  context: DecisionContext,
  decision: Decision,
  currency = "INR",
  swing = 0.1,
): string {
  const lines: string[] = [`# ${title}`, ""];
  const { winner, runnerUp, margin } = decision;

  lines.push(
    runnerUp === null
      ? `Only one option was given: **${winner.label}** at ${money(winner.effectiveUnitCost, currency)} per unit effective cost. There is nothing to compare it against.`
      : `**${winner.label}** costs least: ${money(winner.effectiveUnitCost, currency)} per unit effective cost, ${money(margin!, currency)} (${pct(margin! / runnerUp.effectiveUnitCost)}) below ${runnerUp.label}.`,
  );
  if (decision.closeCall) {
    lines.push("", `**This is a close call.** Moving a single input by ${pct(swing)} shifts cost by up to ${money(decision.largestSwing, currency)} per unit, more than the margin. Treat the ranking as undecided and look at the break-evens below.`);
  }

  lines.push("", "## Cost per unit, by option", "", "| Option | Invoice | Landed | Safety-stock carry | Terms benefit | Effective |", "|---|---|---|---|---|---|");
  for (const result of decision.results) {
    lines.push(`| ${result.label} | ${money(result.invoicePerUnit, currency)} | ${money(result.landed.landedCostPerUnit, currency)} | ${money(result.safetyStockCostPerUnit, currency)} | -${money(result.termsBenefitPerUnit, currency)} | ${money(result.effectiveUnitCost, currency)} |`);
  }

  lines.push("", `## What moves the winner's cost (each input ±${pct(swing)})`, "");
  for (const row of decision.sensitivity) lines.push(`- ${row.label}: ${money(row.low, currency)} to ${money(row.high, currency)} (spread ${money(row.spread, currency)})`);

  if (decision.breakEvens.length > 0 && runnerUp !== null) {
    lines.push("", `## What ${runnerUp.label} would need to win (one change at a time)`, "");
    for (const b of decision.breakEvens) {
      const unit = b.driver === "basicDutyRate" ? pct : (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: 2 });
      lines.push(
        b.value === null
          ? `- ${DRIVER_LABEL[b.driver]}: no value from a hundredth to three times today's would do it.`
          : `- ${DRIVER_LABEL[b.driver]}: today ${unit(b.current)}; costs the same as ${winner.label} at ${unit(b.value)}.`,
      );
    }
  }

  lines.push("", "## Cash needed for one order of " + `${options.find((o) => o.id === winner.id)!.landed.quantity.toLocaleString("en-US")} units`, "");
  for (const event of decision.cash.events) lines.push(`- Day ${event.day}: ${event.label}: ${whole(event.amount, currency)} (balance ${whole(event.cumulative, currency)})`);
  const peak = -decision.cash.peakCash;
  lines.push(
    `- **Peak cash tied up: ${whole(peak, currency)}**; cost that reaches the books: ${whole(winner.landed.totalLandedCost, currency)}.` +
      (peak > winner.landed.totalLandedCost ? " The difference is recoverable tax, returned later." : ""),
  );

  lines.push("", "## Assumptions (all of them)", "");
  lines.push(`- Demand ${context.demandMeanPerDay}/day, daily standard deviation ${context.demandStdDevPerDay}; service level ${pct(context.serviceLevel)}.`);
  lines.push(`- Holding cost ${pct(context.holdingCostRate)} a year; cost of capital ${pct(context.costOfCapitalPerYear)} a year.`);
  for (const option of options) {
    const l = option.landed;
    lines.push(`- ${option.label}: price ${l.unitPriceForeign} × rate ${l.exchangeRate}, freight ${l.freight}, insurance ${l.insurance}, duty ${pct(l.basicDutyRate)}, lead time ${option.leadTimeDays} ± ${option.leadTimeSdDays} days, terms ${option.paymentTermsDays ?? 0} days.`);
  }
  lines.push("", "_Every figure follows from the inputs above. If an input is a guess, so is the answer built on it; the sensitivity list says which guesses matter._");
  return lines.join("\n");
}
