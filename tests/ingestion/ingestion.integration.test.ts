import { UnrecoverableError } from "bullmq";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EMBEDDING_DIMENSIONS, EmbeddingError, type EmbeddingProvider } from "@/lib/embeddings/provider";
import { profileContractor } from "@/lib/ingestion/contractors";
import { ingestSignal, SignalNormalizationError, type SignalIngestionInput } from "@/lib/ingestion/signals";
import { silentLogger } from "@/lib/logger";
import { handleIngestionJob } from "@/lib/queue/signal-ingestion";
import { COLUMBUS, createTestPool, hasTestDb, resetSchema, truncateAll } from "../helpers/db";

/** Records what reached the "model" and returns a distinct unit vector per call position. */
function recordingProvider(): EmbeddingProvider & { inputs: string[][] } {
  const inputs: string[][] = [];
  return {
    model: "fake-embedder",
    dimensions: EMBEDDING_DIMENSIONS,
    inputs,
    async embed(texts) {
      inputs.push([...texts]);
      return texts.map((_, index) => {
        const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
        vector[index] = 1;
        return vector;
      });
    },
  };
}

const permit: SignalIngestionInput = {
  externalId: "accela-2026-00417",
  pillar: "ai_chips",
  title: "Substation pad and control house — Plot 7",
  rawText: "GC needs sparkies and dirt work for substation pad; HVAC replacement on control house after.",
  budget: 3_400_000,
  latitude: COLUMBUS.lat,
  longitude: COLUMBUS.lng,
};

describe("trade normalisation ahead of the embedding model (unit)", () => {
  it("embeds canonical NAICS text first, with slang already translated", async () => {
    const provider = recordingProvider();
    const pool = { query: async () => ({ rows: [{ id: "00000000-0000-4000-8000-000000000001" }] }) } as unknown as Pool;

    const result = await ingestSignal(permit, { pool, embeddings: provider, canonicalWeight: 0.7, logger: silentLogger });

    expect(result.categories).toEqual(["electrical", "high_voltage_electrical", "hvac", "site_preparation"]);
    expect(result.naics).toEqual(["238210", "238220", "238910"]);
    const [[canonical, raw]] = provider.inputs;
    expect(canonical).toContain("Trade category: Electrical. NAICS 238210.");
    expect(canonical).toContain("Trade category: Site preparation and earthwork. NAICS 238910.");
    expect(canonical).not.toMatch(/sparkies|dirt work/i);
    expect(raw).toContain("sparkies");
  });

  it("profiles contractors through the same composition", async () => {
    const provider = recordingProvider();

    const profile = await profileContractor(
      { primaryTrade: "sparky", capabilitiesSummary: "Industrial wiring and switchgear retrofits" },
      provider,
      0.7,
    );

    expect(profile.primaryTrade).toBe("electrical");
    expect(profile.categories).toEqual(["electrical", "high_voltage_electrical"]);
    expect(profile.embedding.composition).toBe("weighted");
  });
});

describe.skipIf(!hasTestDb)("ingestSignal — persistence", () => {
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

  const deps = () => ({ pool, embeddings: recordingProvider(), canonicalWeight: 0.7, logger: silentLogger });

  it("preserves the raw text verbatim and stores canonical tags beside it", async () => {
    const { signalId } = await ingestSignal(permit, deps());

    const { rows } = await pool.query(
      `SELECT raw_signal_text, canonical_naics, standardized_category, required_trades,
              raw_payload->'normalization'->>'composition' AS composition,
              vector_dims(embedding) AS dims
         FROM macro_signals WHERE id = $1`,
      [signalId],
    );
    expect(rows[0]).toEqual({
      raw_signal_text: permit.rawText,
      canonical_naics: ["238210", "238220", "238910"],
      standardized_category: ["electrical", "high_voltage_electrical", "hvac", "site_preparation"],
      // The matcher compares required_trades with contractors.primary_trade, so it must be canonical.
      required_trades: ["electrical", "high_voltage_electrical", "hvac", "site_preparation"],
      composition: "weighted",
      dims: 1536,
    });
  });

  it("is idempotent on external id: re-ingesting updates rather than duplicates", async () => {
    const first = await ingestSignal(permit, deps());
    const second = await ingestSignal({ ...permit, rawText: `${permit.rawText} Also roofers.` }, deps());

    expect(second.signalId).toBe(first.signalId);
    expect(second.categories).toContain("roofing");
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM macro_signals");
    expect(rows[0].n).toBe(1);
  });

  it("records ambiguous terms for review without discarding the signal", async () => {
    const { signalId, ambiguous } = await ingestSignal(
      { ...permit, externalId: "amb-1", rawText: "Sparkies plus a mud crew for the slab." },
      deps(),
    );

    expect(ambiguous.map((a) => a.term)).toEqual(["mud"]);
    const { rows } = await pool.query("SELECT raw_payload->'normalization'->'ambiguous' AS a FROM macro_signals WHERE id = $1", [
      signalId,
    ]);
    expect(rows[0].a).toEqual([{ term: "mud", candidates: ["concrete", "drywall_insulation"] }]);
  });

  it("fails closed when no trade can be identified", async () => {
    const failure = await ingestSignal(
      { ...permit, externalId: "none-1", title: "Board minutes", rawText: "Mud crew, schedule TBD." },
      deps(),
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SignalNormalizationError);
    expect((failure as Error).message).toMatch(/"mud" \(concrete or drywall_insulation\)/);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM macro_signals");
    expect(rows[0].n).toBe(0);
  });

  it("refuses a signal that names a trade outside the vocabulary, even alongside known ones", async () => {
    const failure = await ingestSignal(
      { ...permit, externalId: "partial-1", rawText: "Sparkies and chippies for the fit-out." },
      deps(),
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SignalNormalizationError);
    expect((failure as SignalNormalizationError).unrecognized.map((u) => u.term)).toEqual(["chippies"]);
    expect((failure as Error).message).toMatch(/"chippies" \(Carpentry and framing, NAICS 238130 \/ 238350/);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM macro_signals");
    expect(rows[0].n).toBe(0);
  });

  it("stores the signal once a reviewer acknowledges the unmatched phrase, and records that decision", async () => {
    const input = { ...permit, externalId: "partial-2", rawText: "Sparkies and chippies for the fit-out." };

    const { signalId, categories, acknowledgedUnmatched } = await ingestSignal(
      { ...input, acknowledgedUnmatchedTrades: ["Chippies"] },
      deps(),
    );

    expect(categories).toEqual(["electrical", "high_voltage_electrical"]);
    expect(acknowledgedUnmatched.map((u) => u.term)).toEqual(["chippies"]);
    const { rows } = await pool.query(
      "SELECT raw_payload->'normalization'->'acknowledged_unmatched' AS a FROM macro_signals WHERE id = $1",
      [signalId],
    );
    expect(rows[0].a).toEqual([
      { term: "chippies", reason: "outside_vocabulary", trade: "Carpentry and framing", naics: "238130 / 238350" },
    ]);
  });

  it("still refuses phrases the acknowledgement does not cover", async () => {
    await expect(
      ingestSignal(
        {
          ...permit,
          externalId: "partial-3",
          rawText: "Sparkies, chippies and elevator installers.",
          acknowledgedUnmatchedTrades: ["chippies"],
        },
        deps(),
      ),
    ).rejects.toMatchObject({ unrecognized: [{ term: "elevator installers", reason: "outside_vocabulary", naics: "238290" }] });
  });

  it("refuses explicit trades the vocabulary does not recognise", async () => {
    await expect(
      ingestSignal({ ...permit, externalId: "bad-1", requiredTrades: ["underwater_basket_weaving"] }, deps()),
    ).rejects.toMatchObject({ unknownTrades: ["underwater_basket_weaving"] });
  });

  it("canonical_naics cannot be written directly: it is derived from the trades (0005)", async () => {
    const { signalId } = await ingestSignal(permit, deps());

    await pool.query("UPDATE macro_signals SET canonical_naics = ARRAY['2382'] WHERE id = $1", [signalId]);

    const { rows } = await pool.query("SELECT canonical_naics FROM macro_signals WHERE id = $1", [signalId]);
    expect(rows[0].canonical_naics).toEqual(["238210", "238220", "238910"]);
  });

  it("records the embedding space the vector belongs to", async () => {
    const { signalId } = await ingestSignal(permit, deps());

    const { rows } = await pool.query(
      "SELECT embedding_model, embedding_canonical_weight::float8 AS w, embedded_at IS NOT NULL AS stamped FROM macro_signals WHERE id = $1",
      [signalId],
    );
    expect(rows[0]).toEqual({ embedding_model: "fake-embedder", w: 0.7, stamped: true });
  });
});

describe("handleIngestionJob — error classification", () => {
  const pool = { query: async () => ({ rows: [{ id: "00000000-0000-4000-8000-000000000002" }] }) } as unknown as Pool;

  it("hands the stored signal to matching on success", async () => {
    const handedOff: string[] = [];

    await handleIngestionJob(permit, {
      pool,
      embeddings: recordingProvider(),
      canonicalWeight: 0.7,
      logger: silentLogger,
      onIngested: async (id) => void handedOff.push(id),
    });

    expect(handedOff).toEqual(["00000000-0000-4000-8000-000000000002"]);
  });

  it.each([
    ["an untranslatable signal", { ...permit, title: "x", rawText: "nothing relevant here" }],
    ["a malformed payload", { ...permit, latitude: 999 }],
  ])("does not retry %s", async (_label, payload) => {
    const failure = await handleIngestionJob(payload, {
      pool,
      embeddings: recordingProvider(),
      canonicalWeight: 0.7,
      onIngested: async () => undefined,
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(UnrecoverableError);
  });

  it.each([
    [true, false],
    [false, true],
  ])("an embedding error with retryable=%s is unrecoverable=%s", async (retryable, unrecoverable) => {
    const failing: EmbeddingProvider = {
      model: "x",
      dimensions: EMBEDDING_DIMENSIONS,
      embed: async () => {
        throw new EmbeddingError("provider said no", retryable);
      },
    };

    const failure = await handleIngestionJob(permit, {
      pool,
      embeddings: failing,
      canonicalWeight: 0.7,
      onIngested: async () => undefined,
    }).catch((error: unknown) => error);

    expect(failure instanceof UnrecoverableError).toBe(unrecoverable);
  });
});
