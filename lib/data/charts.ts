/**
 * A line chart as a plain SVG string. No library, no script, renders the same on a page, in an email
 * or in a saved file.
 *
 * Two honesty rules built in: **a missing day breaks the line** (it is never bridged, because a line
 * across a gap shows data nobody measured), and **the y-axis starts at zero** unless asked otherwise
 * (a truncated axis turns a 3% wobble into a cliff). Colours are CSS variables with fallbacks, so the
 * chart follows the page's light and dark themes.
 */
import { esc } from "@/lib/data/escape";
import { fromDay, toDay, type Point } from "@/lib/data/series";

export interface ChartSeries {
  label: string;
  points: readonly Point[];
  /** CSS colour; defaults are chosen to stay distinguishable without relying on hue alone (dash). */
  colour?: string;
  dashed?: boolean;
}

export interface ChartOptions {
  title: string;
  description: string;
  yLabel: string;
  width?: number;
  height?: number;
  /** Start the y-axis at the data minimum instead of zero. Off by default; see the header. */
  truncateAxis?: boolean;
  /** Vertical marks, e.g. the start of a data gap or a known event. */
  marks?: ReadonlyArray<{ date: string; label: string }>;
}

const PAD = { top: 16, right: 16, bottom: 28, left: 56 };

function niceCeil(value: number): number {
  if (value <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const scaled = value / magnitude;
  return (scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 5 ? 5 : 10) * magnitude;
}

const compact = (value: number): string =>
  Math.abs(value) >= 1e6 ? `${(value / 1e6).toFixed(1)}M` : Math.abs(value) >= 1e3 ? `${(value / 1e3).toFixed(0)}k` : String(Math.round(value));

export function lineChartSvg(series: readonly ChartSeries[], options: ChartOptions): string {
  const width = options.width ?? 720;
  const height = options.height ?? 260;
  const all = series.flatMap((entry) => entry.points);
  const values = all.filter((p): p is { date: string; value: number } => p.value !== null);
  if (values.length === 0) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} 60" role="img" aria-label="${esc(options.title)}"><title>${esc(options.title)}</title><text x="8" y="34" font-size="13" fill="currentColor">No data to draw.</text></svg>`;
  }

  const days = all.map((p) => toDay(p.date));
  const x0 = Math.min(...days);
  const x1 = Math.max(...days);
  const dataMax = Math.max(...values.map((p) => p.value));
  const dataMin = Math.min(...values.map((p) => p.value));
  const yMax = niceCeil(dataMax);
  const yMin = options.truncateAxis ? Math.floor(dataMin / (yMax / 10)) * (yMax / 10) : Math.min(0, dataMin);

  const plotW = width - PAD.left - PAD.right;
  const plotH = height - PAD.top - PAD.bottom;
  const sx = (day: number) => PAD.left + (x1 === x0 ? plotW / 2 : ((day - x0) / (x1 - x0)) * plotW);
  const sy = (value: number) => PAD.top + plotH - ((value - yMin) / (yMax - yMin || 1)) * plotH;

  const grid = [0, 0.25, 0.5, 0.75, 1]
    .map((fraction) => {
      const value = yMin + (yMax - yMin) * fraction;
      const y = sy(value);
      return `<line x1="${PAD.left}" x2="${width - PAD.right}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="var(--chart-grid, #8884)" stroke-width="1"/><text x="${PAD.left - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="currentColor" opacity="0.7">${compact(value)}</text>`;
    })
    .join("");

  const xTicks = [0, 0.25, 0.5, 0.75, 1]
    .map((fraction) => {
      const day = Math.round(x0 + (x1 - x0) * fraction);
      return `<text x="${sx(day).toFixed(1)}" y="${height - 8}" text-anchor="middle" font-size="11" fill="currentColor" opacity="0.7">${fromDay(day)}</text>`;
    })
    .join("");

  const defaults = ["var(--chart-1, #2563eb)", "var(--chart-2, #d97706)", "var(--chart-3, #059669)"];
  const lines = series
    .map((entry, index) => {
      const sorted = [...entry.points].sort((a, b) => a.date.localeCompare(b.date));
      let path = "";
      let previousDay: number | null = null;
      for (const point of sorted) {
        const day = toDay(point.date);
        if (point.value === null) {
          previousDay = null;
          continue;
        }
        const connected = previousDay !== null && day - previousDay === 1;
        path += `${connected ? "L" : "M"}${sx(day).toFixed(1)},${sy(point.value).toFixed(1)}`;
        previousDay = day;
      }
      const colour = entry.colour ?? defaults[index % defaults.length];
      return `<path d="${path}" fill="none" stroke="${colour}" stroke-width="${index === 0 ? 1.5 : 2.25}"${entry.dashed ? ' stroke-dasharray="6 4"' : ""} stroke-linejoin="round"><title>${esc(entry.label)}</title></path>`;
    })
    .join("");

  const marks = (options.marks ?? [])
    .map((mark) => {
      const x = sx(toDay(mark.date));
      return `<line x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${PAD.top}" y2="${PAD.top + plotH}" stroke="currentColor" stroke-width="1" stroke-dasharray="2 3" opacity="0.6"><title>${esc(mark.label)}</title></line>`;
    })
    .join("");

  const legend = series.map((entry, index) => `${esc(entry.label)}${index < series.length - 1 ? "; " : ""}`).join("");
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="t d" style="width:100%;height:auto;color:inherit">` +
    `<title id="t">${esc(options.title)}</title><desc id="d">${esc(options.description)} Lines: ${legend}. Vertical axis: ${esc(options.yLabel)}.</desc>` +
    `${grid}${xTicks}${marks}${lines}</svg>`
  );
}
