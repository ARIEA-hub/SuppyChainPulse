/**
 * Daily series: the shape every analysis in lib/data works on, and the arithmetic that must be done
 * carefully (calendar days, full weeks, robust spread).
 *
 * Dates are ISO `YYYY-MM-DD` strings and are handled in UTC throughout. A `Date` in a local zone shifts
 * a DateOnly value by a day, which already bit the PortWatch ingest once.
 */

export interface Point {
  date: string;
  /** null = the day is present but the value is not recorded. A missing day is simply absent. */
  value: number | null;
}

const DAY_MS = 86_400_000;

export const toDay = (iso: string): number => Date.parse(`${iso}T00:00:00Z`) / DAY_MS;
export const fromDay = (day: number): string => new Date(day * DAY_MS).toISOString().slice(0, 10);

export function daysBetween(from: string, to: string): number {
  return toDay(to) - toDay(from);
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function mean(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function stdev(values: readonly number[]): number | null {
  if (values.length < 2) return null;
  const m = mean(values)!;
  return Math.sqrt(values.reduce((sum, value) => sum + (value - m) ** 2, 0) / (values.length - 1));
}

/** Median absolute deviation, scaled to match a standard deviation for roughly normal data. */
export function mad(values: readonly number[]): number | null {
  const m = median(values);
  if (m === null) return null;
  return 1.4826 * (median(values.map((value) => Math.abs(value - m))) ?? 0);
}

export function quantile(values: readonly number[], q: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

export const present = (points: readonly Point[]): Array<{ date: string; value: number }> =>
  points.filter((point): point is { date: string; value: number } => point.value !== null);

export interface Week {
  /** Monday of the week. */
  start: string;
  total: number;
}

/**
 * Totals for **complete** weeks only (Monday to Sunday, all seven days present with a value).
 *
 * A partial week's total is smaller for no reason except that it is partial, and it sits at the very
 * end of the series where a trend test is most sensitive to it. Dropping it is the honest choice, and
 * a week with any gap is dropped for the same reason.
 */
export function completeWeeks(points: readonly Point[]): Week[] {
  const byWeek = new Map<number, Array<number | null>>();
  for (const point of points) {
    const day = toDay(point.date);
    const monday = day - ((day + 3) % 7); // 1970-01-01 was a Thursday: (day+3) % 7 is 0 on Mondays
    const slot = byWeek.get(monday) ?? [];
    slot.push(point.value);
    byWeek.set(monday, slot);
  }
  return [...byWeek.entries()]
    .filter(([, values]) => values.length === 7 && values.every((value) => value !== null))
    .sort(([a], [b]) => a - b)
    .map(([monday, values]) => ({ start: fromDay(monday), total: (values as number[]).reduce((sum, value) => sum + value, 0) }));
}

/** Trailing mean over `window` calendar days; null where the window is not mostly populated. */
export function movingAverage(points: readonly Point[], window: number): Point[] {
  const values = new Map(points.map((point) => [toDay(point.date), point.value]));
  return points.map((point) => {
    const end = toDay(point.date);
    const inWindow: number[] = [];
    for (let day = end - window + 1; day <= end; day++) {
      const value = values.get(day);
      if (value !== undefined && value !== null) inWindow.push(value);
    }
    return { date: point.date, value: inWindow.length >= Math.ceil(window * 0.7) ? mean(inWindow) : null };
  });
}
