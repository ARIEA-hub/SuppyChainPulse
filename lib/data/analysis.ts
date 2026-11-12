/**
 * From a daily series to a short, defensible reading of it.
 *
 * Every finding is a sentence built from computed numbers, and every report also carries the
 * **questions it put to the data** with the answers, so a reader sees what was checked and not only
 * what was found. A trend that has not been tested against the obvious ways of being misleading is a
 * guess in a confident voice.
 *
 * The questions, in the order they are asked:
 *
 *   1. Is enough of it there?                       (quality: gaps, empty days, age)
 *   2. Is the latest stretch final?                 (early vintage: PortWatch revises recent values)
 *   3. Is the trend real, or is it a few weeks?     (trend again with extremes pulled in)
 *   4. Could the season explain it?                 (less than two years cannot rule that out)
 *   5. Is the recent move bigger than usual?        (against week-to-week movement)
 *
 * What it never claims: a cause. Throughput that fell can mean a closure, a diversion, a holiday or a
 * feed that stopped reporting; the data cannot tell these apart.
 */
import { assessQuality, type QualityReport } from "@/lib/data/quality";
import { completeWeeks, daysBetween, type Point } from "@/lib/data/series";
import { recentChange, summarise, trendOf, trendWithoutExtremes, type RecentChange, type Summary, type Trend } from "@/lib/data/stats";

export interface AnalysisInput {
  subject: string;
  metric: string;
  unit: string;
  points: readonly Point[];
  asOf: string;
  /** Observations that were retrieved within `EARLY_VINTAGE_DAYS` of the day they describe. */
  earlyVintageDays?: number;
  source: string;
}

export const EARLY_VINTAGE_DAYS = 14;

export interface Check {
  question: string;
  answer: string;
  concern: boolean;
}

export interface Analysis {
  subject: string;
  metric: string;
  unit: string;
  source: string;
  quality: QualityReport;
  summary: Summary;
  trend: Trend;
  trendRobust: Trend;
  recent: RecentChange | null;
  checks: Check[];
  findings: string[];
  /** One line stating how much weight the findings can bear. */
  confidence: "low" | "moderate" | "reasonable";
}

const pct = (value: number): string => `${value >= 0 ? "+" : "-"}${Math.abs(value * 100).toFixed(1)}%`;
const num = (value: number): string => Math.round(value).toLocaleString("en-US");

export function analyse(input: AnalysisInput): Analysis {
  const quality = assessQuality(input.points, input.asOf);
  const summary = summarise(input.points);
  const weeks = completeWeeks(input.points);
  const trend = trendOf(weeks);
  const trendRobust = trendWithoutExtremes(weeks);
  const recent = recentChange(weeks);
  const spanDays = quality.from && quality.to ? daysBetween(quality.from, quality.to) + 1 : 0;

  const checks: Check[] = [];

  checks.push({
    question: "Is enough of it there?",
    answer: quality.issues.length === 0 ? `Yes: ${quality.presentDays} of ${quality.expectedDays} days, no problems found.` : quality.issues.join(" "),
    concern: quality.verdict !== "usable",
  });

  const early = input.earlyVintageDays ?? 0;
  checks.push({
    question: "Is the latest stretch final?",
    answer:
      early === 0
        ? "Nothing here was retrieved within two weeks of the day it describes."
        : `${early} day(s) were retrieved within ${EARLY_VINTAGE_DAYS} days of the day they describe. PortWatch revises published values, so the most recent figures may change.`,
    concern: early > 0,
  });

  const trendMoved = trend.direction !== trendRobust.direction;
  checks.push({
    question: "Is the trend real, or is it a few unusual weeks?",
    answer:
      trend.direction === "too_little_data"
        ? `${trend.weeks} complete week(s); at least 8 are needed to test for a trend.`
        : trendMoved
          ? `It depends on the extremes: the full series reads "${trend.direction.replace(/_/g, " ")}" but with the most extreme weeks pulled in it reads "${trendRobust.direction.replace(/_/g, " ")}".`
          : `Holds either way: "${trend.direction.replace(/_/g, " ")}".`,
    concern: trendMoved,
  });

  checks.push({
    question: "Could the season explain it?",
    answer:
      spanDays >= 730
        ? "The series spans two years or more, so a seasonal pattern can be compared year on year."
        : `Only ${spanDays} days are held. Less than two years cannot separate a trend from the season, so a "rise" may just be the time of year.`,
    concern: spanDays < 730,
  });

  checks.push({
    question: "Is the recent move bigger than usual?",
    answer:
      recent === null
        ? "The last eight calendar weeks are not all complete (a gap or too little data), so the last four cannot be fairly compared with the four before."
        : recent.beyondUsual
          ? `The last four weeks are ${pct(recent.change)} against the four before, more than twice the usual week-to-week movement (${((recent.usualWeeklyMovement ?? 0) * 100).toFixed(1)}%).`
          : `The last four weeks are ${pct(recent.change)} against the four before, within normal week-to-week movement.`,
    concern: false,
  });

  const findings: string[] = [];
  if (summary.median !== null && summary.p10 !== null && summary.p90 !== null) {
    findings.push(`Typical ${input.metric} for ${input.subject}: ${num(summary.median)} ${input.unit} a day (middle 80% of days between ${num(summary.p10)} and ${num(summary.p90)}).`);
  }
  if (trend.direction === "rising" || trend.direction === "falling") {
    findings.push(
      `Weekly totals are ${trend.direction} across ${trend.weeks} weeks${trend.changeOverSpan !== null ? `, by about ${pct(trend.changeOverSpan)} over the period` : ""}${trendMoved ? ", though this depends on a few extreme weeks" : ""}.`,
    );
  } else if (trend.direction === "no_clear_trend") {
    findings.push(`No clear trend across ${trend.weeks} weeks: the weekly totals move about without a consistent direction.`);
  }
  if (recent !== null) {
    findings.push(`Last four complete weeks average ${num(recent.recentMean)} ${input.unit} a week, ${pct(recent.change)} on the four before${recent.beyondUsual ? " — larger than usual movement" : ""}.`);
  }
  if (quality.lagDays !== null && quality.lagDays > 14) {
    findings.push(`The data stops on ${quality.to}, ${quality.lagDays} days before today. Anything since is unseen.`);
  }

  const concerns = checks.filter((check) => check.concern).length;
  const confidence: Analysis["confidence"] =
    quality.verdict === "not_reliable" || trend.direction === "too_little_data" ? "low" : concerns >= 2 ? "moderate" : "reasonable";

  return { subject: input.subject, metric: input.metric, unit: input.unit, source: input.source, quality, summary, trend, trendRobust, recent, checks, findings, confidence };
}

export function renderAnalysisText(analysis: Analysis): string {
  const lines = [`${analysis.subject}: ${analysis.metric} (${analysis.unit})`, `Source: ${analysis.source}`, `Data quality: ${analysis.quality.verdict.replace(/_/g, " ")}. Weight the findings can bear: ${analysis.confidence}.`, "", "Findings"];
  lines.push(...analysis.findings.map((finding) => `  - ${finding}`));
  lines.push("", "What was checked");
  lines.push(...analysis.checks.map((check) => `  ${check.concern ? "!" : " "} ${check.question} ${check.answer}`));
  lines.push("", "This shows what moved, not why. A fall can be a closure, a diversion, a holiday or a feed that stopped reporting.");
  return lines.join("\n");
}
