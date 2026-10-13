/**
 * The database half of secondary-niche verification (migration 0011): which matches the pass claims,
 * and what recording a verdict does. The model itself is a fake client — no key, no network.
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  collectVerificationBatch,
  DEFAULT_VERIFICATION_MODEL,
  fetchPendingVerifications,
  submitVerificationBatch,
  type BatchRequest,
  type BatchResultEntry,
  type VerificationClient,
} from "@/lib/pipeline/verification";
import { createTestPool, hasTestDb, insertContractorNear, insertSignal, resetSchema, truncateAll } from "../helpers/db";

function fakeClient(results: BatchResultEntry[] = [], model = DEFAULT_VERIFICATION_MODEL): VerificationClient & {
  created: BatchRequest[][];
} {
  const created: BatchRequest[][] = [];
  return {
    created,
    model,
    async createBatch(requests) {
      created.push(requests);
      return { id: "batch_int", processingStatus: "in_progress" };
    },
    async retrieveBatch(id) {
      return { id, processingStatus: "ended" };
    },
    async batchResults() {
      return results;
    },
  };
}

describe.skipIf(!hasTestDb)("secondary-niche verification, against the database", () => {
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

  /** One match in whatever tier and status the test needs. */
  async function match(options: {
    tier?: "high_priority" | "secondary_niche";
    status?: string;
    score?: number;
    capabilities?: string | null;
  } = {}): Promise<{ matchId: string; signalId: string; contractorId: string }> {
    const signalId = await insertSignal(pool, { title: "Data hall cooling loop", trades: ["liquid_cooling"] });
    const contractorId = await insertContractorNear(pool, signalId, {
      milesFromSignal: 5,
      primaryTrade: "liquid_cooling",
      name: "Buckeye Cooling Systems",
    });
    if (options.capabilities !== undefined) {
      await pool.query("UPDATE contractors SET capabilities_summary = $2 WHERE id = $1", [
        contractorId,
        options.capabilities,
      ]);
    }
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO matched_opportunities
         (signal_id, contractor_id, spatial_distance_miles, vector_cosine_score, match_tier, disclosure_mode, match_status)
       VALUES ($1::uuid, $2::uuid, 5, $3::numeric, $4, 'full', $5)
       RETURNING id`,
      [signalId, contractorId, options.score ?? 0.79, options.tier ?? "secondary_niche", options.status ?? "detected"],
    );
    return { matchId: rows[0].id, signalId, contractorId };
  }

  describe("what the pass claims", () => {
    it("takes secondary-niche matches still parked as detected", async () => {
      const { matchId } = await match();

      const pending = await fetchPendingVerifications(pool, DEFAULT_VERIFICATION_MODEL);

      expect(pending.map((item) => item.matchId)).toEqual([matchId]);
      expect(pending[0]).toMatchObject({
        signalTitle: "Data hall cooling loop",
        signalTrades: ["liquid_cooling"],
        contractorPrimaryTrade: "liquid_cooling",
        cosineScore: 0.79,
      });
    });

    it("leaves high-priority matches and anything past detected alone", async () => {
      await match({ tier: "high_priority", score: 0.95 });
      await match({ status: "declined" });

      expect(await fetchPendingVerifications(pool, DEFAULT_VERIFICATION_MODEL)).toEqual([]);
    });

    it("does not re-verify what this model has already judged, but another model may", async () => {
      const { matchId } = await match();
      await pool.query(
        `INSERT INTO match_verifications (match_id, verdict, rationale, model)
         VALUES ($1::uuid, 'qualified', 'already judged', $2)`,
        [matchId, DEFAULT_VERIFICATION_MODEL],
      );

      expect(await fetchPendingVerifications(pool, DEFAULT_VERIFICATION_MODEL)).toEqual([]);
      expect((await fetchPendingVerifications(pool, "claude-sonnet-5-5")).map((item) => item.matchId)).toEqual([matchId]);
    });

    it("orders by score so the most promising of the band go first", async () => {
      const low = await match({ score: 0.781 });
      const high = await match({ score: 0.818 });

      const pending = await fetchPendingVerifications(pool, DEFAULT_VERIFICATION_MODEL);

      expect(pending.map((item) => item.matchId)).toEqual([high.matchId, low.matchId]);
    });
  });

  describe("submitting and collecting", () => {
    it("sends the band and records every verdict against its match", async () => {
      const { matchId } = await match({ capabilities: "Immersion and direct-to-chip cooling installation" });
      const client = fakeClient([
        {
          customId: matchId,
          toolInput: { verdict: "qualified", confidence: 0.88, rationale: "Names direct-to-chip cooling." },
          error: null,
          inputTokens: 1150,
          outputTokens: 60,
        },
      ]);

      const submitted = await submitVerificationBatch(pool, client);
      expect(submitted).toMatchObject({ batchId: "batch_int", submitted: 1 });
      expect(client.created[0][0].custom_id).toBe(matchId);

      const collected = await collectVerificationBatch(pool, client, "batch_int");

      expect(collected).toMatchObject({ status: "complete", recorded: 1, failed: 0 });
      const { rows } = await pool.query<{
        verdict: string;
        confidence: string;
        model: string;
        batch_id: string;
        input_tokens: number;
      }>("SELECT verdict, confidence, model, batch_id, input_tokens FROM match_verifications WHERE match_id = $1", [
        matchId,
      ]);
      expect(rows[0]).toMatchObject({
        verdict: "qualified",
        model: DEFAULT_VERIFICATION_MODEL,
        batch_id: "batch_int",
        input_tokens: 1150,
      });
      expect(Number(rows[0].confidence)).toBeCloseTo(0.88, 3);
    });

    it("does not change the match's tier or status: a verdict sits beside it", async () => {
      const { matchId } = await match();
      const client = fakeClient([
        {
          customId: matchId,
          toolInput: { verdict: "not_qualified", confidence: 0.9, rationale: "Residential installer only." },
          error: null,
          inputTokens: 900,
          outputTokens: 40,
        },
      ]);

      await collectVerificationBatch(pool, client, "batch_int");

      const { rows } = await pool.query<{ match_tier: string; match_status: string }>(
        "SELECT match_tier, match_status FROM matched_opportunities WHERE id = $1",
        [matchId],
      );
      expect(rows[0]).toEqual({ match_tier: "secondary_niche", match_status: "detected" });
    });

    it("is idempotent if the same batch is collected twice", async () => {
      const { matchId } = await match();
      const client = fakeClient([
        {
          customId: matchId,
          toolInput: { verdict: "uncertain", confidence: 0.4, rationale: "Capability text is one line." },
          error: null,
          inputTokens: 800,
          outputTokens: 30,
        },
      ]);

      await collectVerificationBatch(pool, client, "batch_int");
      await collectVerificationBatch(pool, client, "batch_int");

      const { rows } = await pool.query<{ n: string }>("SELECT count(*) AS n FROM match_verifications");
      expect(Number(rows[0].n)).toBe(1);
    });

    it("keeps a disagreement between models visible instead of overwriting it", async () => {
      const { matchId } = await match();
      await collectVerificationBatch(
        pool,
        fakeClient([
          {
            customId: matchId,
            toolInput: { verdict: "not_qualified", confidence: 0.7, rationale: "Adjacent trade." },
            error: null,
            inputTokens: 800,
            outputTokens: 30,
          },
        ]),
        "batch_one",
      );
      await collectVerificationBatch(
        pool,
        fakeClient(
          [
            {
              customId: matchId,
              toolInput: { verdict: "qualified", confidence: 0.85, rationale: "Second look: capability covers it." },
              error: null,
              inputTokens: 820,
              outputTokens: 35,
            },
          ],
          "claude-sonnet-5-5",
        ),
        "batch_two",
      );

      const { rows } = await pool.query<{ verdict: string; model: string }>(
        "SELECT verdict, model FROM match_verifications WHERE match_id = $1 ORDER BY verified_at",
        [matchId],
      );
      expect(rows).toHaveLength(2);
      const latest = await pool.query<{ verdict: string; model: string }>(
        "SELECT verdict, model FROM match_latest_verification WHERE match_id = $1",
        [matchId],
      );
      expect(latest.rows[0]).toMatchObject({ verdict: "qualified", model: "claude-sonnet-5-5" });
    });

    it("is append-only", async () => {
      const { matchId } = await match();
      await pool.query(
        `INSERT INTO match_verifications (match_id, verdict, rationale, model)
         VALUES ($1::uuid, 'qualified', 'first', $2)`,
        [matchId, DEFAULT_VERIFICATION_MODEL],
      );

      await expect(
        pool.query("UPDATE match_verifications SET verdict = 'not_qualified' WHERE match_id = $1", [matchId]),
      ).rejects.toThrow(/append-only/);
      await expect(pool.query("DELETE FROM match_verifications WHERE match_id = $1", [matchId])).rejects.toThrow(
        /append-only/,
      );
    });

    it("goes with the match when the match is deleted", async () => {
      const { matchId } = await match();
      await pool.query(
        `INSERT INTO match_verifications (match_id, verdict, rationale, model)
         VALUES ($1::uuid, 'qualified', 'first', $2)`,
        [matchId, DEFAULT_VERIFICATION_MODEL],
      );

      // A verdict about a match that no longer exists has no subject. Regression for 0013.
      await expect(pool.query("DELETE FROM matched_opportunities WHERE id = $1", [matchId])).resolves.toBeTruthy();

      const { rows } = await pool.query<{ n: string }>("SELECT count(*) AS n FROM match_verifications");
      expect(Number(rows[0].n)).toBe(0);
    });

    it("refuses a verdict with no rationale: an unexplained judgement is not reviewable", async () => {
      const { matchId } = await match();

      await expect(
        pool.query(
          `INSERT INTO match_verifications (match_id, verdict, rationale, model) VALUES ($1::uuid, 'qualified', '   ', $2)`,
          [matchId, DEFAULT_VERIFICATION_MODEL],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    });
  });
});
