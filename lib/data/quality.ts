/**
 * Is this series fit to draw conclusions from? A report, not a gate.
 *
 * Cleaning here means *finding and describing* problems, never silently repairing them. Filling a gap
 * or clipping an outlier would put numbers in front of a reader that nobody measured. Every issue is
 * listed with its size so the reader can judge; the analysis then uses only what was actually there.
 *
 * Verdicts, in words a buyer can act on:
 *
 *   usable          nothing found that should change how the numbers are read
 *   use_with_care   something found that could mislead; read the issues first
 *   not_reliable    too much is missing or wrong to support a trend
 */
import { daysBetween, fromDay, mad, median, present, toDay, type Point } from "@/lib/data/series";

export interface GapRun {
  from: string;
  to: string;
  days: number;
}

export interface Outlier {
  date: string;
  value: number;
  /** Distance from the median in robust standard deviations. */
  score: number;
}

export interface QualityReport {
  from: string | null;
  to: string | null;
  expectedDays: number;
  presentDays: number;
  /** Days absent altogether. */
  missingDays: number;
  missingRuns: GapRun[];
  /** Days present but with no value. */
  emptyDays: number;
  negativeDays: number;
  zeroDays: number;
  longestZeroRun: number;
  outliers: Outlier[];
  /** Days between the last observation and `asOf`. */
  lagDays: number | null;
  verdict: "usable" | "use_with_care" | "not_reliable";
  issues: string[];
}

export const OUTLIER_SCORE = 5;
const MAX_REPORTED_OUTLIERS = 10;

export function assessQuality(points: readonly Point[], asOf: string): QualityReport {
  const sorted = [...points].sort((a, b) => a.date.localeCompare(b.date));
  if (sorted.length === 0) {
    return {
      from: null, to: null, expectedDays: 0, presentDays: 0, missingDays: 0, missingRuns: [], emptyDays: 0,
      negativeDays: 0, zeroDays: 0, longestZeroRun: 0, outliers: [], lagDays: null, verdict: "not_reliable",
      issues: ["There is no data."],
    };
  }

  const from = sorted[0].date;
  const to = sorted[sorted.length - 1].date;
  const expectedDays = daysBetween(from, to) + 1;
  const have = new Set(sorted.map((point) => point.date));

  const missingRuns: GapRun[] = [];
  let runStart: number | null = null;
  for (let day = toDay(from); day <= toDay(to) + 1; day++) {
    const absent = day <= toDay(to) && !have.has(fromDay(day));
    if (absent && runStart === null) runStart = day;
    if (!absent && runStart !== null) {
      missingRuns.push({ from: fromDay(runStart), to: fromDay(day - 1), days: day - runStart });
      runStart = null;
    }
  }
  const missingDays = expectedDays - have.size;

  const values = present(sorted);
  const emptyDays = sorted.length - values.length;
  const negativeDays = values.filter((point) => point.value < 0).length;
  const zeroDays = values.filter((point) => point.value === 0).length;

  // A run is consecutive calendar days. A missing day breaks it: two zeros with a gap between them
  // are not three days at zero, and the gap is reported separately.
  let longestZeroRun = 0;
  let current = 0;
  let previousDate: string | null = null;
  for (const point of sorted) {
    const adjacent = previousDate !== null && daysBetween(previousDate, point.date) === 1;
    current = point.value === 0 ? (adjacent ? current + 1 : 1) : 0;
    longestZeroRun = Math.max(longestZeroRun, current);
    previousDate = point.date;
  }

  const centre = median(values.map((point) => point.value));
  const spread = mad(values.map((point) => point.value));
  const allOutliers: Outlier[] =
    centre === null || spread === null || spread === 0
      ? []
      : values
          .map((point) => ({ date: point.date, value: point.value, score: (point.value - centre) / spread }))
          .filter((entry) => Math.abs(entry.score) >= OUTLIER_SCORE)
          .sort((a, b) => Math.abs(b.score) - Math.abs(a.score));
  // The list shown is capped; the count in the message is not.
  const outliers = allOutliers.slice(0, MAX_REPORTED_OUTLIERS);

  const lagDays = daysBetween(to, asOf);

  const issues: string[] = [];
  const missingShare = missingDays / expectedDays;
  if (missingDays > 0) {
    const longest = missingRuns.reduce((a, b) => (b.days > a.days ? b : a), missingRuns[0]);
    issues.push(`${missingDays} of ${expectedDays} days are absent (${(missingShare * 100).toFixed(1)}%); the longest gap is ${longest.days} day(s) from ${longest.from}.`);
  }
  if (emptyDays > 0) issues.push(`${emptyDays} day(s) are present with no value.`);
  if (negativeDays > 0) issues.push(`${negativeDays} day(s) are negative, which a count or tonnage cannot be.`);
  if (longestZeroRun >= 3) issues.push(`The series sits at zero for ${longestZeroRun} days in a row: a real closure, or a feed that stopped reporting. The data cannot tell which.`);
  if (outliers.length > 0) issues.push(`${allOutliers.length} day(s) are extreme (${OUTLIER_SCORE}+ robust deviations from typical), the largest on ${outliers[0].date}. They are kept, not removed.`);
  if (lagDays > 14) issues.push(`The latest observation is ${lagDays} days old (${to}). Nothing newer has been loaded.`);

  const verdict: QualityReport["verdict"] =
    values.length < 28 || missingShare > 0.1 || negativeDays > 0
      ? "not_reliable"
      : issues.length > 0
        ? "use_with_care"
        : "usable";
  if (values.length < 28) issues.unshift(`Only ${values.length} usable day(s): too few to say anything about a trend.`);

  return { from, to, expectedDays, presentDays: have.size, missingDays, missingRuns, emptyDays, negativeDays, zeroDays, longestZeroRun, outliers, lagDays, verdict, issues };
}
