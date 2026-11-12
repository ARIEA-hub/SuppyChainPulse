/**
 * Summary statistics and trend, chosen to be hard to fool.
 *
 * Daily shipping data is noisy, skewed and autocorrelated, so a textbook regression on days reports
 * confident trends that are not there. This works on **complete weekly totals** (which removes the
 * day-of-week pattern and the partial-week artefact), uses rank-based methods (so a few extreme weeks
 * cannot dominate), and says "no clear trend" when that is the honest answer.
 *
 * The Mann-Kendall test below does not correct for tied values or serial correlation; with ties rare
 * in weekly totals and ~50 weeks at most, that is acceptable, and the result is described as an
 * indication, not proof.
 */
import { completeWeeks, mean, median, quantile, stdev, present, toDay, type Point, type Week } from "@/lib/data/series";

export interface Summary {
  n: number;
  mean: number | null;
  median: number | null;
  sd: number | null;
  min: number | null;
  max: number | null;
  p10: number | null;
  p90: number | null;
}

export function summarise(points: readonly Point[]): Summary {
  const values = present(points).map((point) => point.value);
  return {
    n: values.length,
    mean: mean(values),
    median: median(values),
    sd: stdev(values),
    min: values.length ? Math.min(...values) : null,
    max: values.length ? Math.max(...values) : null,
    p10: quantile(values, 0.1),
    p90: quantile(values, 0.9),
  };
}

export type TrendDirection = "rising" | "falling" | "no_clear_trend" | "too_little_data";

export interface Trend {
  direction: TrendDirection;
  weeks: number;
  /** Theil-Sen slope: median of pairwise slopes, in units per week. */
  slopePerWeek: number | null;
  /** Total change over the span implied by the slope, as a share of the median weekly total. */
  changeOverSpan: number | null;
  /** Mann-Kendall z. |z| >= 1.96 is the conventional 5% line. */
  z: number | null;
}

export const MIN_WEEKS_FOR_TREND = 8;

export function trendOf(weeks: readonly Week[]): Trend {
  const n = weeks.length;
  if (n < MIN_WEEKS_FOR_TREND) return { direction: "too_little_data", weeks: n, slopePerWeek: null, changeOverSpan: null, z: null };

  const totals = weeks.map((week) => week.total);
  // Calendar position, not array position: weeks dropped for gaps must widen the interval, or a slope
  // measured across a three-month hole would be read as if the weeks were adjacent.
  const position = weeks.map((week) => toDay(week.start) / 7);
  let s = 0;
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    for (let j = i + 1; j < n; j++) {
      s += Math.sign(totals[j] - totals[i]);
      slopes.push((totals[j] - totals[i]) / (position[j] - position[i]));
    }
  }
  const variance = (n * (n - 1) * (2 * n + 5)) / 18;
  const z = s === 0 ? 0 : (s - Math.sign(s)) / Math.sqrt(variance);
  const slope = median(slopes)!;
  const level = median(totals)!;

  return {
    direction: Math.abs(z) < 1.96 ? "no_clear_trend" : z > 0 ? "rising" : "falling",
    weeks: n,
    slopePerWeek: slope,
    changeOverSpan: level === 0 ? null : (slope * (position[n - 1] - position[0])) / level,
    z,
  };
}

/** The same trend after pulling the most extreme weeks in to the 10th and 90th percentiles. */
export function trendWithoutExtremes(weeks: readonly Week[]): Trend {
  const totals = weeks.map((week) => week.total);
  const low = quantile(totals, 0.1);
  const high = quantile(totals, 0.9);
  if (low === null || high === null) return trendOf(weeks);
  return trendOf(weeks.map((week) => ({ start: week.start, total: Math.min(Math.max(week.total, low), high) })));
}

export interface RecentChange {
  recentMean: number;
  priorMean: number;
  /** Fractional change, e.g. -0.12 for 12% lower. */
  change: number;
  /** Typical week-to-week movement (sd of weekly % changes) across the whole series. */
  usualWeeklyMovement: number | null;
  /** True only when the change is larger than twice the usual weekly movement. */
  beyondUsual: boolean;
}

export function recentChange(weeks: readonly Week[], window = 4): RecentChange | null {
  if (weeks.length < window * 2) return null;
  // The eight weeks compared must be the eight most recent calendar weeks. If a gap sits among them,
  // "the last four against the four before" would silently compare weeks months apart.
  const tail = weeks.slice(-window * 2);
  if (toDay(tail[tail.length - 1].start) - toDay(tail[0].start) !== (window * 2 - 1) * 7) return null;
  const recent = weeks.slice(-window).map((week) => week.total);
  const prior = weeks.slice(-window * 2, -window).map((week) => week.total);
  const recentMean = mean(recent)!;
  const priorMean = mean(prior)!;
  if (priorMean === 0) return null;

  const movements: number[] = [];
  for (let i = 1; i < weeks.length; i++) {
    if (weeks[i - 1].total !== 0) movements.push((weeks[i].total - weeks[i - 1].total) / weeks[i - 1].total);
  }
  const usual = stdev(movements);
  const change = (recentMean - priorMean) / priorMean;
  return { recentMean, priorMean, change, usualWeeklyMovement: usual, beyondUsual: usual !== null && Math.abs(change) > 2 * usual };
}

export const weeklyTotals = completeWeeks;
