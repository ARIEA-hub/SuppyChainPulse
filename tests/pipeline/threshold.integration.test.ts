/**
 * Spec §10 test 3 — vector match threshold (VECTOR_MATCH_THRESHOLD = 0.78).
 *
 * Three layers, each proving something different:
 *
 *   1. calibration (unit)  — the F1 sweep is correct, and 0.78 is F1-optimal on the golden set;
 *   2. the gate (database) — golden pairs run through the real matcher SQL: >= 0.78 kept, < 0.78
 *      dropped, including float4 round-off at the exact boundary;
 *   3. the model (live)    — only with LIVE_EMBEDDING_TESTS=1 and OPENAI_API_KEY: embeds the golden text with the production
 *      composite embedder and checks spec §10 test 3 literally. This is the only layer that can
 *      validate the *value* 0.78; layers 1-2 use placeholder scores (see the golden fixture).
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { composeTradeEmbedding, cosineSimilarity } from "@/lib/embeddings/composite";
import { createOpenAIEmbeddingProvider, loadEmbeddingConfig } from "@/lib/embeddings/provider";
import { silentLogger } from "@/lib/logger";
import { calibrateThreshold, isF1Optimal, metricsAtThreshold, type LabelledScore } from "@/lib/pipeline/calibration";
import { loadPipelineConfig } from "@/lib/pipeline/config";
import { executeSignalPipeline } from "@/lib/pipeline/matcher";
import { canonicalEmbeddingText, normalizeTradeText } from "@/lib/pipeline/normalizer";
import { GOLDEN_TRADE_PAIRS } from "@/lib/pipeline/golden-trade-pairs";
import {
  createTestPool,
  FakeCopyGenerator,
  hasTestDb,
  insertContractorNear,
  insertPolicy,
  insertSignal,
  resetSchema,
  truncateAll,
  vectorWithCosine,
} from "../helpers/db";

const THRESHOLD = 0.78;
const golden: LabelledScore[] = GOLDEN_TRADE_PAIRS.map((pair) => ({ score: pair.assumedScore, match: pair.match }));

describe("spec §10 test 3 — calibration", () => {
  it("0.78 is F1-optimal on the golden set", () => {
    expect(isF1Optimal(golden, THRESHOLD)).toBe(true);
    expect(metricsAtThreshold(golden, THRESHOLD)).toMatchObject({ precision: 1, recall: 1, f1: 1 });
  });

  it("the old 0.65 floor lets the golden false positives through", () => {
    // Counted from the fixture, so extending the golden set cannot quietly make this vacuous.
    const admitted = GOLDEN_TRADE_PAIRS.filter((pair) => !pair.match && pair.assumedScore >= 0.65);
    const positives = GOLDEN_TRADE_PAIRS.filter((pair) => pair.match).length;

    const old = metricsAtThreshold(golden, 0.65);

    expect(admitted.length).toBeGreaterThan(0);
    expect(old.falsePositives).toBe(admitted.length);
    expect(old.precision).toBeCloseTo(positives / (positives + admitted.length), 10);
    expect(old.precision).toBeLessThan(metricsAtThreshold(golden, THRESHOLD).precision);
  });

  it("is a dataset worth calibrating on: hard negatives, and no label on the wrong side of the gate", () => {
    const ids = new Set(GOLDEN_TRADE_PAIRS.map((pair) => pair.id));
    expect(ids.size).toBe(GOLDEN_TRADE_PAIRS.length);

    // Placeholder scores must agree with the labels, or the gate tests below prove nothing.
    for (const pair of GOLDEN_TRADE_PAIRS) {
      expect(pair.assumedScore >= THRESHOLD).toBe(pair.match);
    }
    // The cutoff is decided by same-industry pairs; easy ones separate under any threshold.
    const hardNegatives = GOLDEN_TRADE_PAIRS.filter((pair) => !pair.match && pair.difficulty === "hard");
    expect(hardNegatives.length).toBeGreaterThanOrEqual(15);
    expect(GOLDEN_TRADE_PAIRS.filter((pair) => pair.match).length).toBeGreaterThanOrEqual(20);
  });

  it("the sweep finds the max-margin cut between the classes", () => {
    const calibration = calibrateThreshold([
      { score: 0.9, match: true },
      { score: 0.8, match: true },
      { score: 0.6, match: false },
      { score: 0.5, match: false },
    ]);

    expect(calibration.f1).toBe(1);
    expect(calibration.lowerExclusive).toBe(0.6);
    expect(calibration.upperInclusive).toBe(0.8);
    expect(calibration.threshold).toBeCloseTo(0.7, 12);
  });

  it("trades precision for recall when the classes overlap", () => {
    const calibration = calibrateThreshold([
      { score: 0.9, match: true },
      { score: 0.8, match: false },
      { score: 0.7, match: true },
      { score: 0.4, match: false },
    ]);

    // Accepting down to 0.7 gives P=2/3, R=1 (F1=0.8); stopping at 0.9 gives P=1, R=1/2 (F1=0.67).
    expect(calibration.f1).toBeCloseTo(0.8, 10);
    expect(calibration.upperInclusive).toBe(0.7);
  });

  it("refuses to calibrate without a positive example", () => {
    expect(() => calibrateThreshold([{ score: 0.9, match: false }])).toThrow(/positive/);
  });
});

describe.skipIf(!hasTestDb)("spec §10 test 3 — the gate, through the matcher SQL", () => {
  let pool: Pool;
  // MATCH_MAX_RESULTS would otherwise truncate the lowest-scoring golden pairs before the gate is
  // reached; what is under test here is the threshold, not the cap.
  const config = { ...loadPipelineConfig({}), maxResults: GOLDEN_TRADE_PAIRS.length + 10 };

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await truncateAll(pool);
  });

  async function matched(signalId: string): Promise<Map<string, string>> {
    const { rows } = await pool.query<{ company_name: string; match_tier: string }>(
      `SELECT c.company_name, m.match_tier FROM matched_opportunities m JOIN contractors c ON c.id = m.contractor_id
        WHERE m.signal_id = $1`,
      [signalId],
    );
    return new Map(rows.map((row) => [row.company_name, row.match_tier]));
  }

  it("keeps every golden pair at or above 0.78 and drops every pair below it", async () => {
    const signalId = await insertSignal(pool);
    for (const [index, pair] of GOLDEN_TRADE_PAIRS.entries()) {
      await insertContractorNear(pool, signalId, {
        name: pair.id,
        // Inside the 100-mile radius whatever the fixture's size: distance is not what this tests.
        milesFromSignal: 5 + (index % 20) * 4,
        embedding: vectorWithCosine(pair.assumedScore),
      });
    }

    await executeSignalPipeline({ signalId }, { pool, copyGenerator: new FakeCopyGenerator(), config, logger: silentLogger });

    const kept = [...(await matched(signalId)).keys()].sort();
    const expected = GOLDEN_TRADE_PAIRS.filter((pair) => pair.match).map((pair) => pair.id).sort();
    expect(kept).toEqual(expected);
  });

  it("a score exactly on a threshold is kept despite float4 storage", async () => {
    // pgvector returns 0.8199999928 for a vector built at 0.82; a bare `>=` demoted it (measured).
    const signalId = await insertSignal(pool);
    await insertContractorNear(pool, signalId, { name: "on-0.82", milesFromSignal: 5, embedding: vectorWithCosine(0.82) });
    await insertContractorNear(pool, signalId, { name: "on-0.78", milesFromSignal: 6, embedding: vectorWithCosine(0.78) });

    await executeSignalPipeline({ signalId }, { pool, copyGenerator: new FakeCopyGenerator(), config, logger: silentLogger });

    const tiers = await matched(signalId);
    expect(tiers.get("on-0.82")).toBe("high_priority");
    expect(tiers.get("on-0.78")).toBe("secondary_niche");
  });

  it("applies the same floor to regulatory notices", async () => {
    const signalId = await insertSignal(pool, { visible: false });
    // Contractor-to-policy similarity is what counts for a notice: dot of the two constructed vectors.
    await insertContractorNear(pool, signalId, { name: "relevant", milesFromSignal: 5, embedding: vectorWithCosine(0.9) });
    await insertContractorNear(pool, signalId, { name: "noise", milesFromSignal: 6, embedding: vectorWithCosine(-0.2) });
    await insertPolicy(pool, { embedding: vectorWithCosine(0.9) });

    await executeSignalPipeline({ signalId }, { pool, copyGenerator: new FakeCopyGenerator(), config, logger: silentLogger });

    expect([...(await matched(signalId)).keys()]).toEqual(["relevant"]);
  });
});

// Deliberately double-gated. A key in the shell (or loaded from .env by a script) must never make a
// test suite spend money by accident, so the live layer also needs an explicit opt-in:
//   LIVE_EMBEDDING_TESTS=1 OPENAI_API_KEY=... npx vitest run tests/pipeline/threshold.integration.test.ts
const apiKey = process.env.OPENAI_API_KEY;
const liveOptIn = process.env.LIVE_EMBEDDING_TESTS === "1";

describe.skipIf(!apiKey || !liveOptIn)("spec §10 test 3 — live embedding model", () => {
  const embeddingConfig = loadEmbeddingConfig();
  const provider = createOpenAIEmbeddingProvider({ apiKey: apiKey ?? "", model: embeddingConfig.model });

  async function embed(text: string): Promise<number[]> {
    const { categories } = normalizeTradeText(text);
    const { vector } = await composeTradeEmbedding(
      provider,
      { canonicalText: canonicalEmbeddingText(categories), rawText: text },
      embeddingConfig.canonicalWeight,
    );
    return vector;
  }

  it("scores 'Liquid Submersion Cooling' vs 'Data Center Chillers' above 0.82, and above 'General Plumbing'", async () => {
    const [cooling, chillers, plumbing] = await Promise.all([
      embed("Liquid Submersion Cooling"),
      embed("Data Center Chillers"),
      embed("General Plumbing"),
    ]);

    const specialised = cosineSimilarity(cooling, chillers);
    const generic = cosineSimilarity(cooling, plumbing);
    console.info(`[§10 test 3] specialised=${specialised.toFixed(4)} generic=${generic.toFixed(4)}`);
    expect(specialised).toBeGreaterThan(0.82);
    expect(specialised).toBeGreaterThan(generic);
  }, 60_000);

  it("0.78 is within 0.05 F1 of the optimum for the live model on the golden text", async () => {
    const scored: LabelledScore[] = [];
    for (const pair of GOLDEN_TRADE_PAIRS) {
      scored.push({ score: cosineSimilarity(await embed(pair.need), await embed(pair.capability)), match: pair.match });
    }

    const best = calibrateThreshold(scored);
    const atConfigured = metricsAtThreshold(scored, THRESHOLD);
    console.info(
      `[calibration] configured 0.78 -> F1 ${atConfigured.f1.toFixed(3)}; optimum ${best.threshold.toFixed(4)} -> F1 ${best.f1.toFixed(3)}`,
    );
    expect(atConfigured.f1).toBeGreaterThanOrEqual(best.f1 - 0.05);
  }, 120_000);
});
