import { describe, expect, it } from "vitest";
import { EMBEDDING_DIMENSIONS, type EmbeddingProvider } from "@/lib/embeddings/provider";
import {
  buildCalibrationReport,
  createTextEmbedder,
  estimateGoldenTokens,
  scoreGoldenPairs,
  type ScoredPair,
} from "@/lib/pipeline/calibration-run";
import { GOLDEN_TRADE_PAIRS, type GoldenPair } from "@/lib/pipeline/golden-trade-pairs";

/** Returns the vector assigned to each text, and records every call. */
function stubProvider(vectors: Record<string, number[]>): EmbeddingProvider & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    model: "stub",
    dimensions: EMBEDDING_DIMENSIONS,
    calls,
    async embed(texts) {
      calls.push([...texts]);
      return texts.map((text) => {
        const vector = vectors[text] ?? new Array<number>(EMBEDDING_DIMENSIONS).fill(0).map((_, i) => (i === 0 ? 1 : 0));
        return vector;
      });
    },
  };
}

function axis(index: number, tilt = 0): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  vector[index] = Math.sqrt(1 - tilt * tilt);
  vector[index + 1] = tilt;
  return vector;
}

const pair = (id: string, overrides: Partial<GoldenPair> = {}): GoldenPair => ({
  id,
  need: `${id} need`,
  capability: `${id} capability`,
  match: true,
  assumedScore: 0.9,
  difficulty: "hard",
  ...overrides,
});

describe("createTextEmbedder", () => {
  it("embeds each distinct text once, however many pairs reuse it", async () => {
    const provider = stubProvider({});
    const embed = createTextEmbedder(provider, 0.7);

    await Promise.all([embed("switchgear"), embed("switchgear"), embed("roofing")]);

    const embedded = provider.calls.flat();
    expect(embedded.filter((text) => text === "switchgear")).toHaveLength(1);
    expect(embedded.filter((text) => text === "roofing")).toHaveLength(1);
  });
});

describe("scoreGoldenPairs", () => {
  it("scores each pair and marks whether the configured threshold gets it right", async () => {
    const pairs = [pair("identical"), pair("orthogonal", { match: false })];
    const provider = stubProvider({
      "identical need": axis(10),
      "identical capability": axis(10),
      "orthogonal need": axis(20),
      "orthogonal capability": axis(40),
    });

    const scored = await scoreGoldenPairs(provider, 1, pairs, 0.78);

    expect(scored[0].score).toBeCloseTo(1, 10);
    expect(scored[0].correct).toBe(true);
    expect(scored[1].score).toBeCloseTo(0, 10);
    expect(scored[1].correct).toBe(true); // labelled "no match" and scored below the threshold
  });
});

describe("buildCalibrationReport", () => {
  const scored = (entries: Array<[id: string, score: number, match: boolean, difficulty?: "hard" | "easy"]>): ScoredPair[] =>
    entries.map(([id, score, match, difficulty = "hard"]) => ({ id, score, match, difficulty, correct: score >= 0.78 === match }));

  it("keeps the configured threshold when it is within tolerance of the optimum", () => {
    const report = buildCalibrationReport(
      scored([
        ["a", 0.95, true],
        ["b", 0.8, true],
        ["c", 0.6, false],
        ["d", 0.4, false],
      ]),
      { model: "m", canonicalWeight: 0.7, configuredThreshold: 0.78 },
    );

    expect(report.configured).toMatchObject({ precision: 1, recall: 1, f1: 1 });
    expect(report.verdict).toBe("keep");
    expect(report.separation).toMatchObject({
      highestNegative: expect.objectContaining({ id: "c" }),
      lowestPositive: expect.objectContaining({ id: "b" }),
    });
  });

  it("calls for recalibration when the configured threshold is clearly wrong", () => {
    // Every positive sits below 0.78, so the configured cutoff finds nothing while 0.5 is perfect.
    const report = buildCalibrationReport(
      scored([
        ["a", 0.7, true],
        ["b", 0.65, true],
        ["c", 0.6, true],
        ["d", 0.3, false],
        ["e", 0.2, false],
      ]),
      { model: "m", canonicalWeight: 0.7, configuredThreshold: 0.78 },
    );

    expect(report.configured.f1).toBe(0);
    expect(report.optimum.f1).toBe(1);
    expect(report.verdict).toBe("recalibrate");
    expect(report.optimum.threshold).toBeGreaterThan(0.3);
    expect(report.optimum.threshold).toBeLessThanOrEqual(0.6);
  });

  it("reports the hard pairs separately, because they decide the cutoff", () => {
    const report = buildCalibrationReport(
      scored([
        ["hard-pos", 0.8, true, "hard"],
        ["hard-neg", 0.79, false, "hard"],
        ["easy-neg", 0.1, false, "easy"],
      ]),
      { model: "m", canonicalWeight: 0.7, configuredThreshold: 0.78 },
    );

    // Overall precision is flattered by the easy negative; on hard pairs alone it is 50%.
    expect(report.configured.precision).toBeCloseTo(0.5, 10);
    expect(report.configuredOnHardPairs.precision).toBeCloseTo(0.5, 10);
    expect(report.configuredOnHardPairs.falsePositives).toBe(1);
    expect(report.scores[0].id).toBe("hard-pos"); // sorted by score, highest first
  });
});

describe("estimateGoldenTokens", () => {
  it("prices every distinct text in the golden set once", () => {
    const estimate = estimateGoldenTokens(GOLDEN_TRADE_PAIRS);

    expect(estimate.upper).toBeGreaterThan(0);
    expect(estimate.upper).toBeGreaterThan(estimate.expected);
    // Needs are reused across pairs, so the set costs less than pair-by-pair embedding would.
    const naive = GOLDEN_TRADE_PAIRS.length * 2;
    const distinct = new Set(GOLDEN_TRADE_PAIRS.flatMap((p) => [p.need, p.capability])).size;
    expect(distinct).toBeLessThan(naive);
  });
});
