/**
 * The re-embedding runner and the canonical policy write path, against a fake embedding provider.
 * Everything here runs without an API key; the fake is deterministic so vectors can be compared.
 */
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EMBEDDING_DIMENSIONS, EmbeddingError, type EmbeddingProvider } from "@/lib/embeddings/provider";
import { embeddingSpaceReport, isUniform } from "@/lib/embeddings/provenance";
import { PolicyJurisdictionError, PolicyTradeError, upsertPolicy } from "@/lib/ingestion/policies";
import { reembedAll, reembedTarget } from "@/lib/ingestion/reembed";
import { ingestSignal } from "@/lib/ingestion/signals";
import { silentLogger } from "@/lib/logger";
import { COLUMBUS, createTestPool, hasTestDb, insertContractorNear, insertPolicy, insertSignal, resetSchema, truncateAll } from "../helpers/db";

const MODEL = "fake-embedder-v1";
const WEIGHT = 0.7;

/** Deterministic: the same text always yields the same unit-ish vector; different texts differ. */
function fakeProvider(model = MODEL, options: { failOnCall?: number } = {}): EmbeddingProvider & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    model,
    dimensions: EMBEDDING_DIMENSIONS,
    calls,
    async embed(texts) {
      calls.push([...texts]);
      if (options.failOnCall !== undefined && calls.length === options.failOnCall) {
        throw new EmbeddingError("simulated 429", true, 429);
      }
      return texts.map((text) => {
        const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
        const digest = createHash("sha256").update(`${model}:${text}`).digest();
        for (let index = 0; index < 32; index++) vector[index] = digest[index] / 255 + 0.01;
        return vector;
      });
    },
  };
}

describe.skipIf(!hasTestDb)("re-embedding runner", () => {
  let pool: Pool;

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

  const deps = (embeddings: EmbeddingProvider = fakeProvider()) => ({
    pool,
    embeddings,
    model: embeddings.model,
    canonicalWeight: WEIGHT,
    logger: silentLogger,
  });

  /** A signal, three contractors and a policy, all written with synthetic vectors and no provenance. */
  async function seedLegacyVectors(): Promise<void> {
    const signalId = await insertSignal(pool, { space: null });
    await insertContractorNear(pool, signalId, { name: "A", milesFromSignal: 5, primaryTrade: "electrical", space: null });
    await insertContractorNear(pool, signalId, {
      name: "B",
      milesFromSignal: 6,
      primaryTrade: "hvac",
      secondaryTrades: ["hvac", "plumbing"],
      space: null,
    });
    await insertContractorNear(pool, signalId, { name: "C", milesFromSignal: 7, space: null });
    await insertPolicy(pool, { space: null });
  }

  it("brings every table into the current space, then reports it uniform", async () => {
    await seedLegacyVectors();
    expect(isUniform(await embeddingSpaceReport(pool, { model: MODEL, canonicalWeight: WEIGHT }))).toBe(false);

    const reports = await reembedAll(deps());

    expect(reports.map((r) => [r.target, r.stale, r.reembedded, r.failed.length])).toEqual([
      ["contractors", 3, 3, 0],
      ["signals", 1, 1, 0],
      ["policies", 1, 1, 0],
    ]);
    const space = await embeddingSpaceReport(pool, { model: MODEL, canonicalWeight: WEIGHT });
    expect(isUniform(space)).toBe(true);
    expect(space.map((row) => [row.table, row.model, row.canonicalWeight, row.rows])).toEqual([
      ["contractors", MODEL, 0.7, 3],
      ["macro_signals", MODEL, 0.7, 1],
      ["regulatory_policies", MODEL, 0.7, 1],
    ]);
  });

  it("is idempotent: a second run finds nothing stale and makes no API calls", async () => {
    await seedLegacyVectors();
    await reembedAll(deps());

    const provider = fakeProvider();
    const reports = await reembedAll(deps(provider));

    expect(reports.every((r) => r.stale === 0)).toBe(true);
    expect(provider.calls).toEqual([]);
  });

  it("a model change makes every vector stale again", async () => {
    await seedLegacyVectors();
    await reembedAll(deps());

    const reports = await reembedAll(deps(fakeProvider("fake-embedder-v2")));

    expect(reports.map((r) => r.reembedded)).toEqual([3, 1, 1]);
  });

  it("a canonical-weight change makes every vector stale again", async () => {
    await seedLegacyVectors();
    await reembedAll(deps());

    const reports = await reembedAll({ ...deps(), canonicalWeight: 0.8 });

    expect(reports.map((r) => r.reembedded)).toEqual([3, 1, 1]);
  });

  it("writes canonical trades back alongside the vector", async () => {
    await seedLegacyVectors();

    const [contractors] = await reembedAll(deps(), { targets: ["contractors"] });

    const { rows } = await pool.query(
      "SELECT primary_trade, secondary_trades, standardized_category, canonical_naics FROM contractors WHERE company_name = 'B'",
    );
    // The duplicate primary is dropped from secondaries; categories and NAICS are populated.
    expect(rows[0]).toEqual({
      primary_trade: "hvac",
      secondary_trades: ["plumbing"],
      standardized_category: ["hvac", "plumbing"],
      canonical_naics: ["238220"],
    });
    expect(contractors.tradeChanges).toBe(3);
  });

  it("embeds a legacy signal from title and description when it has no raw text", async () => {
    await insertSignal(pool, { title: "Chiller plant retrofit", description: "Replace two 800-ton chillers.", space: null });
    const provider = fakeProvider();

    await reembedTarget("signals", deps(provider));

    const [[canonical, raw]] = provider.calls;
    expect(canonical).toBe("Trade category: Data-center liquid cooling. NAICS 238220.");
    expect(raw).toBe("Chiller plant retrofit\nReplace two 800-ton chillers.");
  });

  it("uses raw_signal_text for a signal that has it", async () => {
    await ingestSignal(
      {
        pillar: "ai_chips",
        title: "Plot 7",
        rawText: "Sparkies and dirt work for the pad.",
        budget: 1,
        latitude: COLUMBUS.lat,
        longitude: COLUMBUS.lng,
      },
      { pool, embeddings: fakeProvider("old-model"), canonicalWeight: WEIGHT, logger: silentLogger },
    );
    const provider = fakeProvider();

    await reembedTarget("signals", deps(provider));

    expect(provider.calls[0][1]).toBe("Sparkies and dirt work for the pad.");
  });

  it("is resumable: an interrupted run keeps finished rows, and the rerun does only the rest", async () => {
    const signalId = await insertSignal(pool, { space: null });
    for (let index = 0; index < 5; index++) {
      await insertContractorNear(pool, signalId, { name: `Co ${index}`, milesFromSignal: 5 + index, space: null });
    }

    // Batches of 2 run sequentially; the 3rd provider call (first row of batch 2) fails.
    await expect(
      reembedTarget("contractors", deps(fakeProvider(MODEL, { failOnCall: 3 })), { batchSize: 2, concurrency: 1 }),
    ).rejects.toThrow(/simulated 429/);
    const done = await pool.query("SELECT count(*)::int AS n FROM contractors WHERE embedding_model = $1", [MODEL]);
    expect(done.rows[0].n).toBe(2);

    const provider = fakeProvider();
    const report = await reembedTarget("contractors", deps(provider), { batchSize: 2 });

    expect(report.reembedded).toBe(3);
    expect(provider.calls).toHaveLength(3);
  });

  it("pages through more rows than one batch", async () => {
    const signalId = await insertSignal(pool, { space: null });
    for (let index = 0; index < 7; index++) {
      await insertContractorNear(pool, signalId, { name: `Co ${index}`, milesFromSignal: 5 + index, space: null });
    }

    const report = await reembedTarget("contractors", deps(), { batchSize: 3 });

    expect(report).toMatchObject({ stale: 7, reembedded: 7 });
  });

  it("a dry run reports without calling the model or writing", async () => {
    await seedLegacyVectors();

    const reports = await reembedAll({ pool, model: MODEL, canonicalWeight: WEIGHT, logger: silentLogger }, { dryRun: true });

    expect(reports.map((r) => [r.stale, r.reembedded])).toEqual([[3, 0], [1, 0], [1, 0]]);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM contractors WHERE embedding_model IS NOT NULL");
    expect(rows[0].n).toBe(0);
  });

  it("refuses a provider whose model does not match the target space", async () => {
    await expect(reembedTarget("contractors", { ...deps(fakeProvider("other")), model: MODEL })).rejects.toThrow(
      /does not match target space/,
    );
  });

  it("a directly overwritten vector is picked up again on the next run", async () => {
    await seedLegacyVectors();
    await reembedAll(deps());
    await pool.query("UPDATE contractors SET embedding = embedding WHERE company_name = 'A'");
    await pool.query(
      "UPDATE contractors SET embedding = (SELECT embedding FROM contractors WHERE company_name = 'B') WHERE company_name = 'A'",
    );

    const [report] = await reembedAll(deps(), { targets: ["contractors"] });

    expect(report.reembedded).toBe(1);
  });
});

describe.skipIf(!hasTestDb)("upsertPolicy — canonical affected_trades", () => {
  let pool: Pool;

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

  const writeDeps = () => ({ pool, embeddings: fakeProvider(), canonicalWeight: WEIGHT });
  const policy = {
    policyCode: "EPA_SEC_111",
    title: "EPA Section 111 emissions limits",
    jurisdiction: "US-FEDERAL",
    impactSummary: "New limits for stationary sources.",
    affectedTrades: ["Sparkies", "dirt work", "liquid_cooling"],
    enforcementDate: "2027-06-30",
  };

  it("canonicalises colloquial trades and stores provenance", async () => {
    const { policyId } = await upsertPolicy(policy, writeDeps());

    const { rows } = await pool.query(
      "SELECT affected_trades, canonical_naics, embedding_model, embedding_canonical_weight::float8 AS w FROM regulatory_policies WHERE id = $1",
      [policyId],
    );
    expect(rows[0]).toEqual({
      affected_trades: ["electrical", "liquid_cooling", "site_preparation"],
      canonical_naics: ["238210", "238220", "238910"],
      embedding_model: MODEL,
      w: 0.7,
    });
  });

  it("closes the loop: a canonical policy overlaps a canonical signal's required trades", async () => {
    await upsertPolicy({ ...policy, affectedTrades: ["sparkies"] }, writeDeps());
    await insertSignal(pool, { trades: ["electrical"] });

    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM regulatory_policies p JOIN macro_signals s ON p.affected_trades && s.required_trades",
    );
    expect(rows[0].n).toBe(1);
  });

  it("updates in place on policy_code", async () => {
    const first = await upsertPolicy(policy, writeDeps());
    const second = await upsertPolicy({ ...policy, affectedTrades: ["roofers"] }, writeDeps());

    expect(second.policyId).toBe(first.policyId);
    expect(second.plan.affectedTrades).toEqual(["roofing"]);
  });

  it("refuses trades the vocabulary does not know", async () => {
    await expect(upsertPolicy({ ...policy, affectedTrades: ["underwater basket weaving"] }, writeDeps())).rejects.toBeInstanceOf(
      PolicyTradeError,
    );
  });

  it("explains an unknown jurisdiction instead of surfacing a raw foreign-key error", async () => {
    await expect(upsertPolicy({ ...policy, jurisdiction: "US-ATLANTIS" }, writeDeps())).rejects.toBeInstanceOf(
      PolicyJurisdictionError,
    );
  });
});
