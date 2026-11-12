/**
 * One-page sourcing decision from a file of options.
 *
 *   npm run finance -- --file=decision.json [--out=decision.md]
 *
 * The file is { "title", "currency", "context": DecisionContext, "options": SourcingOption[] }.
 * See docs/CAPABILITIES.md for a worked example. Reads and computes only; touches no database.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { decide, renderDecisionMarkdown } from "@/lib/finance/decision";

const landed = z.object({
  quantity: z.number().positive(),
  unitPriceForeign: z.number().nonnegative(),
  exchangeRate: z.number().positive(),
  freight: z.number().nonnegative(),
  insurance: z.number().nonnegative(),
  basicDutyRate: z.number().nonnegative(),
  socialWelfareSurchargeRate: z.number().nonnegative().optional(),
  importTaxRate: z.number().nonnegative().optional(),
  importTaxRecoverable: z.boolean().optional(),
  clearingAndHandling: z.number().nonnegative().optional(),
  costOfCapitalPerYear: z.number().nonnegative().optional(),
  transitDays: z.number().nonnegative().optional(),
});

export const decisionFile = z.object({
  title: z.string().min(1),
  currency: z.string().min(1).default("INR"),
  context: z.object({
    demandMeanPerDay: z.number().positive(),
    demandStdDevPerDay: z.number().nonnegative(),
    serviceLevel: z.number().gt(0).lt(1),
    holdingCostRate: z.number().nonnegative(),
    costOfCapitalPerYear: z.number().nonnegative(),
  }),
  options: z
    .array(
      z.object({
        id: z.string().min(1),
        label: z.string().min(1),
        landed,
        leadTimeDays: z.number().positive(),
        leadTimeSdDays: z.number().nonnegative(),
        paymentTermsDays: z.number().nonnegative().optional(),
      }),
    )
    .min(1),
});

const arg = (name: string): string | undefined => process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);

const file = arg("file");
if (file === undefined) {
  console.error("Use --file=<decision.json> [--out=<file.md>]");
  process.exit(1);
}
try {
  const parsed = decisionFile.parse(JSON.parse(readFileSync(file, "utf8")));
  const markdown = renderDecisionMarkdown(parsed.title, parsed.options, parsed.context, decide(parsed.options, parsed.context), parsed.currency);
  const out = arg("out");
  if (out) writeFileSync(out, markdown);
  else console.log(markdown);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
