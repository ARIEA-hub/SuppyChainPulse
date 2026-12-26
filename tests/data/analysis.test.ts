/**
 * Reading shipping data without being fooled. Each case is a way a series misleads.
 */
import { describe, expect, it } from "vitest";
import { analyse } from "@/lib/data/analysis";
import { lineChartSvg } from "@/lib/data/charts";
import { assessQuality } from "@/lib/data/quality";
import { completeWeeks, fromDay, movingAverage, toDay, type Point } from "@/lib/data/series";
import { recentChange, trendOf, trendWithoutExtremes } from "@/lib/data/stats";

/** `days` consecutive days from a Monday, value from `f(i)`. 2026-01-05 is a Monday. */
const MONDAY = "2026-01-05";
const series = (days: number, f: (i: number) => number | null, start = MONDAY): Point[] =>
  Array.from({ length: days }, (_, i) => ({ date: fromDay(toDay(start) + i), value: f(i) }));

describe("weeks", () => {
  it("counts Monday to Sunday and drops a partial week", () => {
    const weeks = completeWeeks(series(17, () => 10)); // 2 full weeks + 3 days
    expect(weeks.map((w) => w.start)).toEqual(["2026-01-05", "2026-01-12"]);
    expect(weeks[0].total).toBe(70);
  });
  it("drops a week with a missing day or an empty value", () => {
    const points = series(14, (i) => (i === 3 ? null : 1));
    expect(completeWeeks(points)).toHaveLength(1);
  });
  it("is not shifted by the local time zone", () => {
    expect(toDay("2026-01-05") % 7).toBe(4); // a Monday sits at a fixed phase of the epoch day count
  });
});

describe("quality", () => {
  it("reports a gap rather than bridging it", () => {
    const points = series(60, () => 5).filter((_, i) => i < 20 || i >= 40);
    const q = assessQuality(points, "2026-03-06");
    expect(q.missingDays).toBe(20);
    expect(q.missingRuns[0]).toMatchObject({ from: fromDay(toDay(MONDAY) + 20), days: 20 });
    expect(q.verdict).toBe("not_reliable");
  });
  it("flags an extreme day without removing it", () => {
    const points = series(60, (i) => (i === 30 ? 5000 : 100 + (i % 5)));
    const q = assessQuality(points, "2026-03-06");
    expect(q.outliers[0].value).toBe(5000);
    expect(q.presentDays).toBe(60);
    expect(q.verdict).toBe("use_with_care");
  });
  it("cannot tell a closure from a feed that stopped, and says so", () => {
    const q = assessQuality(series(60, (i) => (i >= 10 && i < 16 ? 0 : 50 + (i % 3))), "2026-03-06");
    expect(q.longestZeroRun).toBe(6);
    expect(q.issues.join(" ")).toMatch(/cannot tell which/);
  });
  it("calls old data old", () => {
    expect(assessQuality(series(60, () => 5), "2026-06-01").lagDays).toBeGreaterThan(14);
  });
  it("negative values make a count unreliable", () => {
    expect(assessQuality(series(60, (i) => (i === 3 ? -4 : 5)), "2026-03-06").verdict).toBe("not_reliable");
  });
  it("handles no data", () => {
    expect(assessQuality([], "2026-03-06").verdict).toBe("not_reliable");
  });
});

describe("trend", () => {
  const weeks = (totals: number[]) => totals.map((total, i) => ({ start: fromDay(toDay(MONDAY) + i * 7), total }));

  it("finds a steady rise", () => {
    expect(trendOf(weeks([10, 12, 13, 15, 17, 18, 21, 22, 25, 26])).direction).toBe("rising");
  });
  it("says no clear trend for noise", () => {
    expect(trendOf(weeks([10, 14, 9, 13, 10, 15, 9, 12, 14, 10])).direction).toBe("no_clear_trend");
  });
  it("refuses to call a trend from a handful of weeks", () => {
    expect(trendOf(weeks([1, 2, 3, 4])).direction).toBe("too_little_data");
  });
  it("measures slope in calendar weeks across a gap, not in array steps", () => {
    const a = weeks([10, 11, 12, 13, 14, 15, 16, 17]);
    const gappy = a.map((w, i) => (i < 4 ? w : { ...w, start: fromDay(toDay(w.start) + 70) })); // ten weeks missing
    expect(trendOf(gappy).slopePerWeek!).toBeLessThan(trendOf(a).slopePerWeek!);
  });
  it("does not compare weeks that are not adjacent", () => {
    const w = weeks([5, 5, 5, 5, 6, 6, 6, 6]).map((x, i) => (i < 4 ? x : { ...x, start: fromDay(toDay(x.start) + 70) }));
    expect(recentChange(w)).toBeNull();
  });
  it("is not fooled by one huge spike at the end of a noisy series", () => {
    const t = weeks([10, 14, 9, 13, 10, 15, 9, 12, 14, 10, 11, 900]);
    expect(trendOf(t).direction).toBe("no_clear_trend");
    expect(trendWithoutExtremes(t).direction).toBe("no_clear_trend");
  });
  it("keeps calling a sustained shift a rise, with or without the extremes", () => {
    const t = weeks([10, 10, 11, 10, 10, 11, 10, 10, 11, 200, 210, 220]);
    expect(trendOf(t).direction).toBe("rising");
    expect(trendWithoutExtremes(t).direction).toBe("rising");
  });
});

describe("analysis", () => {
  const base = { subject: "Testport", metric: "tonnage", unit: "tonnes", source: "test", asOf: "2026-12-01" };

  it("warns that under two years cannot separate trend from season", () => {
    const a = analyse({ ...base, points: series(280, (i) => 100 + i) });
    expect(a.checks.find((c) => c.question.includes("season"))?.concern).toBe(true);
  });
  it("gives low weight to a series with a long hole", () => {
    const a = analyse({ ...base, points: series(300, () => 100).filter((_, i) => i < 100 || i > 220) });
    expect(a.confidence).toBe("low");
  });
  it("warns when recent values were retrieved soon after the fact", () => {
    const a = analyse({ ...base, points: series(280, () => 100), earlyVintageDays: 9 });
    expect(a.checks.find((c) => c.question.includes("final"))?.concern).toBe(true);
  });
  it("never states a cause", () => {
    const text = JSON.stringify(analyse({ ...base, points: series(280, (i) => 100 + i) }).findings);
    expect(text).not.toMatch(/because|due to|caused/i);
  });
});

describe("charts", () => {
  it("breaks the line at a gap instead of bridging it", () => {
    const points = series(10, () => 5).filter((_, i) => i !== 5);
    const svg = lineChartSvg([{ label: "x", points }], { title: "t", description: "d", yLabel: "u" });
    expect((svg.match(/M[\d.]+,/g) ?? []).length).toBe(2);
  });
  it("starts the axis at zero by default", () => {
    const svg = lineChartSvg([{ label: "x", points: series(10, () => 100) }], { title: "t", description: "d", yLabel: "u" });
    expect(svg).toContain(">0<");
  });
  it("escapes text it embeds", () => {
    const svg = lineChartSvg([{ label: "<script>", points: series(3, () => 1) }], { title: '"><img src=x>', description: "d", yLabel: "u" });
    expect(svg).not.toContain("<script>");
    expect(svg).not.toContain("<img");
  });
  it("draws something honest when there is nothing", () => {
    expect(lineChartSvg([{ label: "x", points: [] }], { title: "t", description: "d", yLabel: "u" })).toContain("No data");
  });
  it("moving average needs the window mostly filled", () => {
    const ma = movingAverage(series(10, (i) => (i < 3 ? null : 4)), 7);
    expect(ma[3].value).toBeNull();
    expect(ma[9].value).toBe(4);
  });
});

describe("quality: runs and counts", () => {
  it("does not join zeros across a missing day into one run", () => {
    // days 0 and 2,3 are zero; day 1 is absent. The run is 2, not 3.
    const points: Point[] = [
      { date: "2026-02-01", value: 0 },
      { date: "2026-02-03", value: 0 },
      { date: "2026-02-04", value: 0 },
      { date: "2026-02-05", value: 5 },
    ];
    expect(assessQuality(points, "2026-02-06").longestZeroRun).toBe(2);
  });

  it("still counts genuinely consecutive zeros", () => {
    const points = series(6, (i) => (i < 4 ? 0 : 9), "2026-02-01");
    expect(assessQuality(points, "2026-02-07").longestZeroRun).toBe(4);
  });

  it("reports the true number of extreme days, not the capped list length", () => {
    // 60 days near 100, with 14 spikes.
    const points = series(60, (i) => (i % 4 === 0 && i < 56 ? 100000 : 100 + (i % 3)), "2026-02-01");
    const report = assessQuality(points, "2026-04-05");
    expect(report.outliers).toHaveLength(10);
    expect(report.issues.join(" ")).toMatch(/14 day\(s\) are extreme/);
  });
});
