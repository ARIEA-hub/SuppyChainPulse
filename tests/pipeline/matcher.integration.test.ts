import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { silentLogger } from "@/lib/logger";
import { recordConsent } from "@/lib/outreach/consent";
import { loadPipelineConfig, type PipelineConfig } from "@/lib/pipeline/config";
import { executeSignalPipeline } from "@/lib/pipeline/matcher";
import { SignalNotFoundError, SignalNotReadyError } from "@/lib/pipeline/types";
import { CONFIDENTIAL_ALIAS } from "@/lib/pipeline/masking";
import {
  ACTIVE_SPACE,
  createTestPool,
  FakeCopyGenerator,
  hasTestDb,
  insertContractorNear,
  insertPolicy,
  insertSignal,
  recordingLogger,
  resetSchema,
  truncateAll,
  vectorWithCosine,
  ZERO_VECTOR,
  compliantOutreach,
  TEST_OUTREACH_ENV,
} from "../helpers/db";

interface MatchRow {
  company_name: string;
  match_tier: string;
  match_status: string;
  disclosure_mode: string;
  generated_copy: string | null;
  distance: number;
  score: number;
}

describe.skipIf(!hasTestDb)("executeSignalPipeline — PostGIS + pgvector", () => {
  let pool: Pool;
  const defaults = loadPipelineConfig(TEST_OUTREACH_ENV);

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

  function run(
    signalId: string,
    options: { generator?: FakeCopyGenerator; config?: PipelineConfig; logger?: typeof silentLogger } = {},
  ) {
    return executeSignalPipeline(
      { signalId },
      {
        pool,
        copyGenerator: options.generator ?? new FakeCopyGenerator(),
        config: options.config ?? defaults,
        logger: options.logger ?? silentLogger,
      },
    );
  }

  async function matchRows(signalId: string): Promise<MatchRow[]> {
    const { rows } = await pool.query(
      `SELECT c.company_name, m.match_tier, m.match_status, m.disclosure_mode, m.generated_copy,
              m.spatial_distance_miles::float8 AS distance, m.vector_cosine_score::float8 AS score
         FROM matched_opportunities m JOIN contractors c ON c.id = m.contractor_id
        WHERE m.signal_id = $1
        ORDER BY m.vector_cosine_score DESC, c.company_name`,
      [signalId],
    );
    return rows;
  }

  describe("spec §10 test 1 — spatial match verification", () => {
    it("includes a contractor 12 miles away and excludes one 115 miles away", async () => {
      const signalId = await insertSignal(pool); // Columbus, OH
      await insertContractorNear(pool, signalId, { name: "Contractor A", milesFromSignal: 12 });
      await insertContractorNear(pool, signalId, { name: "Contractor B", milesFromSignal: 115 });

      const result = await run(signalId);

      const rows = await matchRows(signalId);
      expect(rows.map((r) => r.company_name)).toEqual(["Contractor A"]);
      expect(rows[0].distance).toBeCloseTo(12, 1);
      expect(result).toMatchObject({ status: "success", matched: 1 });
    });

    it("draws the boundary at 100 miles (160,934 m), on both sides", async () => {
      const signalId = await insertSignal(pool);
      await insertContractorNear(pool, signalId, { name: "Inside 99.9", milesFromSignal: 99.9 });
      await insertContractorNear(pool, signalId, { name: "Outside 100.1", milesFromSignal: 100.1 });

      await run(signalId);

      expect((await matchRows(signalId)).map((r) => r.company_name)).toEqual(["Inside 99.9"]);
    });

    it("handles southern/eastern-hemisphere coordinates (lat/lng not swapped, negative latitude)", async () => {
      const sydney = { lat: -33.8688, lng: 151.2093 };
      const signalId = await insertSignal(pool, { location: sydney });
      // Australian recipients need consent on file before any first message (0007); this test is
      // about coordinates, so give both of them it.
      for (const [name, milesFromSignal, bearingDegrees] of [
        ["East 20mi", 20, 90],
        ["South 150mi", 150, 180],
      ] as const) {
        const email = `${name.toLowerCase().replace(/[^a-z]+/g, ".")}@contractor.example`;
        const contractorId = await insertContractorNear(pool, signalId, { name, milesFromSignal, bearingDegrees, email });
        await recordConsent(pool, { email, contractorId, basis: "express", source: "web_form", evidence: `form ${name}` });
      }

      await run(signalId);

      const rows = await matchRows(signalId);
      expect(rows.map((r) => r.company_name)).toEqual(["East 20mi"]);
      expect(rows[0].distance).toBeCloseTo(20, 1);
    });
  });

  describe("asymmetric masking — confidential signals (supersedes spec §10 test 2)", () => {
    it("routes a confidential signal to verified contractors only, with the project masked", async () => {
      const signalId = await insertSignal(pool, { visible: false, title: "Halcyon Ridge Biocontainment Expansion" });
      await insertContractorNear(pool, signalId, { name: "Vetted Co", milesFromSignal: 10, verified: true });
      await insertContractorNear(pool, signalId, { name: "Unvetted Co", milesFromSignal: 12, verified: false });
      const generator = new FakeCopyGenerator();
      const { messages, logger } = recordingLogger();

      const result = await run(signalId, { generator, logger });

      const rows = await matchRows(signalId);
      expect(rows.map((r) => [r.company_name, r.disclosure_mode])).toEqual([["Vetted Co", "masked"]]);
      expect(result).toMatchObject({ status: "success", disclosure: "asymmetric", maskedMatches: 1 });
      expect(messages).toContain("[PRIVACY GATE]: Signal visibility is OFF.");

      // The model was asked for masked copy and never received the project's identity.
      expect(generator.callsFor("full")).toHaveLength(0);
      const masked = generator.callsFor("masked");
      expect(masked).toHaveLength(1);
      expect(JSON.stringify(masked[0])).not.toContain("Halcyon");
      expect(masked[0].alias).toBe(CONFIDENTIAL_ALIAS);
    });

    it("marks the signal as confidential_masked without destroying raw_payload", async () => {
      const signalId = await insertSignal(pool, { visible: false });
      await pool.query(`UPDATE macro_signals SET raw_payload = '{"agency":"DOE"}' WHERE id = $1`, [signalId]);

      await run(signalId);

      const { rows } = await pool.query("SELECT raw_payload FROM macro_signals WHERE id = $1", [signalId]);
      expect(rows[0].raw_payload).toEqual({ agency: "DOE", processed_type: "confidential_masked" });
    });

    it("emits jurisdiction-scoped policy notices carrying no project reference", async () => {
      const signalId = await insertSignal(pool, { visible: false, trades: ["liquid_cooling"] });
      // 500 miles west (Missouri): far outside the 100-mile radius but inside the policy's US-FEDERAL
      // boundary. Policy scope is the jurisdiction, not the project's area.
      await insertContractorNear(pool, signalId, { name: "Distant Co", milesFromSignal: 500, bearingDegrees: 270 });
      await insertPolicy(pool, { code: "BABA_STEEL_2026", affectedTrades: ["liquid_cooling"] });
      const generator = new FakeCopyGenerator();

      const result = await run(signalId, { generator });

      const rows = await matchRows(signalId);
      expect(rows.map((r) => [r.company_name, r.disclosure_mode])).toEqual([["Distant Co", "policy_only"]]);
      expect(result).toMatchObject({ policyNotices: 1, maskedMatches: 0 });

      const notices = generator.callsFor("policy_only");
      expect(notices).toHaveLength(1);
      expect(notices[0].policyCode).toBe("BABA_STEEL_2026");
      expect(JSON.stringify(notices[0])).not.toMatch(/budget|alias|proximity|Hyperscale/i);
    });

    it("does not send a contractor both a masked match and a policy notice for one signal", async () => {
      const signalId = await insertSignal(pool, { visible: false });
      await insertContractorNear(pool, signalId, { name: "Vetted Co", milesFromSignal: 10, verified: true });
      await insertPolicy(pool, { affectedTrades: ["liquid_cooling"] });

      const result = await run(signalId);

      const rows = await matchRows(signalId);
      expect(rows).toHaveLength(1);
      expect(rows[0].disclosure_mode).toBe("masked");
      expect(result).toMatchObject({ maskedMatches: 1, policyNotices: 0 });
    });

    it("sends nothing when no contractor is verified and no policy applies", async () => {
      const signalId = await insertSignal(pool, { visible: false });
      await insertContractorNear(pool, signalId, { milesFromSignal: 5, verified: false });
      const generator = new FakeCopyGenerator();

      const result = await run(signalId, { generator });

      expect(await matchRows(signalId)).toHaveLength(0);
      expect(generator.calls).toHaveLength(0);
      expect(result).toMatchObject({ matched: 0, maskedMatches: 0, policyNotices: 0 });
    });

    it("restores the Phase 1 total halt under CONFIDENTIAL_DISCLOSURE_MODE=halt", async () => {
      const signalId = await insertSignal(pool, { visible: false });
      await insertContractorNear(pool, signalId, { milesFromSignal: 5, verified: true });
      const generator = new FakeCopyGenerator();

      const result = await run(signalId, {
        generator,
        config: { ...defaults, confidentialDisclosureMode: "halt" },
      });

      expect(result).toEqual({ status: "halted_by_privacy_gate", signalId, matched: 0 });
      expect(await matchRows(signalId)).toHaveLength(0);
      expect(generator.calls).toHaveLength(0);
      const { rows } = await pool.query("SELECT raw_payload->>'processed_type' AS t FROM macro_signals WHERE id = $1", [
        signalId,
      ]);
      expect(rows[0].t).toBe("internal_only");
    });

    it("discards the batch if visibility flips to OFF while copy is being generated", async () => {
      const signalId = await insertSignal(pool);
      await insertContractorNear(pool, signalId, { milesFromSignal: 10 });
      const generator = new FakeCopyGenerator();
      generator.beforeReturn = async () => {
        await pool.query("UPDATE macro_signals SET project_visibility_state = false WHERE id = $1", [signalId]);
      };

      const result = await run(signalId, { generator });

      // The copy was written from unredacted data, so it cannot be downgraded to masked in place.
      expect(generator.callsFor("full")).toHaveLength(1);
      expect(result.status).toBe("halted_by_privacy_gate");
      expect(await matchRows(signalId)).toHaveLength(0);
    });

    it("re-runs a now-confidential signal through the masked path", async () => {
      const signalId = await insertSignal(pool, { title: "Halcyon Ridge Biocontainment Expansion" });
      await insertContractorNear(pool, signalId, { name: "Vetted Co", milesFromSignal: 10, verified: true });
      await run(signalId); // public: full disclosure
      expect((await matchRows(signalId))[0].disclosure_mode).toBe("full");

      await pool.query("DELETE FROM matched_opportunities WHERE signal_id = $1", [signalId]);
      await pool.query("UPDATE macro_signals SET project_visibility_state = false WHERE id = $1", [signalId]);
      const generator = new FakeCopyGenerator();

      await run(signalId, { generator });

      expect((await matchRows(signalId))[0].disclosure_mode).toBe("masked");
      expect(generator.callsFor("masked")).toHaveLength(1);
    });
  });

  describe("database backstops for confidential disclosure", () => {
    it("rejects a full-disclosure row for a confidential signal", async () => {
      const signalId = await insertSignal(pool, { visible: false });
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5 });
      // Compliant in every other respect, so the privacy gate is the only thing that can reject it.
      const { token, copy } = await compliantOutreach(pool, contractorId);

      await expect(
        pool.query(
          `INSERT INTO matched_opportunities
             (signal_id, contractor_id, spatial_distance_miles, vector_cosine_score, match_tier,
              disclosure_mode, match_status, generated_copy, unsubscribe_token)
           VALUES ($1, $2, 5, 0.9, 'high_priority', 'full', 'outreach_queued', $3, $4)`,
          [signalId, contractorId, copy, token],
        ),
      ).rejects.toMatchObject({ code: "23514", message: expect.stringMatching(/privacy gate/) });
    });

    it("permits a masked row to queue and send for the same signal", async () => {
      const signalId = await insertSignal(pool, { visible: false });
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5 });
      const { token, copy } = await compliantOutreach(pool, contractorId);

      await pool.query(
        `INSERT INTO matched_opportunities
           (signal_id, contractor_id, spatial_distance_miles, vector_cosine_score, match_tier,
            disclosure_mode, match_status, generated_copy, unsubscribe_token, sent_at)
         VALUES ($1, $2, 5, 0.9, 'high_priority', 'masked', 'outreach_sent', $3, $4, clock_timestamp())`,
        [signalId, contractorId, copy, token],
      );

      expect((await matchRows(signalId))[0].match_status).toBe("outreach_sent");
    });

    it("blocks promoting a masked row to full after the fact", async () => {
      const signalId = await insertSignal(pool, { visible: false });
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5 });
      await pool.query(
        `INSERT INTO matched_opportunities
           (signal_id, contractor_id, spatial_distance_miles, vector_cosine_score, match_tier, disclosure_mode)
         VALUES ($1, $2, 5, 0.9, 'high_priority', 'masked')`,
        [signalId, contractorId],
      );

      await expect(
        pool.query("UPDATE matched_opportunities SET disclosure_mode = 'full' WHERE signal_id = $1", [signalId]),
      ).rejects.toMatchObject({ code: "23514" });
    });

    it("rejects masked copy that contains the confidential project title", async () => {
      const title = "Halcyon Ridge Biocontainment Expansion";
      const signalId = await insertSignal(pool, { visible: false, title });
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5 });

      await expect(
        pool.query(
          `INSERT INTO matched_opportunities
             (signal_id, contractor_id, spatial_distance_miles, vector_cosine_score, match_tier,
              disclosure_mode, generated_copy)
           VALUES ($1, $2, 5, 0.9, 'high_priority', 'masked', $3)`,
          [signalId, contractorId, `Subject: opportunity\n\nWe are staffing ${title} next quarter.`],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    });

    it("requires a policy_id on a policy_only row", async () => {
      const signalId = await insertSignal(pool, { visible: false });
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5 });

      await expect(
        pool.query(
          `INSERT INTO matched_opportunities
             (signal_id, contractor_id, spatial_distance_miles, vector_cosine_score, match_tier, disclosure_mode)
           VALUES ($1, $2, 5, 0.9, 'high_priority', 'policy_only')`,
          [signalId, contractorId],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    });

    it("will not notify one contractor of the same policy twice", async () => {
      const first = await insertSignal(pool, { visible: false });
      const second = await insertSignal(pool, { visible: false });
      const contractorId = await insertContractorNear(pool, first, { milesFromSignal: 5 });
      const policyId = await insertPolicy(pool);
      const insert = (signalId: string) =>
        pool.query(
          `INSERT INTO matched_opportunities
             (signal_id, contractor_id, policy_id, spatial_distance_miles, vector_cosine_score,
              match_tier, disclosure_mode)
           VALUES ($1, $2, $3, 5, 0.9, 'high_priority', 'policy_only')`,
          [signalId, contractorId, policyId],
        );

      await insert(first);

      await expect(insert(second)).rejects.toMatchObject({ code: "23505" });
    });

    it("requires verified_at whenever is_verified is set", async () => {
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, { milesFromSignal: 5 });

      await expect(
        pool.query("UPDATE contractors SET is_verified = true, verified_at = NULL WHERE id = $1", [contractorId]),
      ).rejects.toMatchObject({ code: "23514" });
    });
  });

  describe("spec §3.1 similarity bands + ranking", () => {
    it("tiers, filters and orders contractors correctly", async () => {
      const signalId = await insertSignal(pool, { trades: ["liquid_cooling"] });
      const near = (name: string, cosine: number, extra: Parameters<typeof insertContractorNear>[2] extends infer T ? Partial<T> : never = {}) =>
        insertContractorNear(pool, signalId, {
          name,
          milesFromSignal: 20,
          embedding: vectorWithCosine(cosine),
          ...extra,
        });

      await near("A high 0.95", 0.95);
      await near("B high 0.90", 0.9);
      await near("I secondary-trade 0.85", 0.85, { primaryTrade: "hvac", secondaryTrades: ["liquid_cooling"] });
      await near("C niche 0.80", 0.8);
      await near("J below floor 0.70", 0.7); // passed the old 0.65 floor; dropped by VECTOR_MATCH_THRESHOLD
      await near("D rejected 0.50", 0.5);
      await near("E zero vector (NaN)", 0.9, { embedding: ZERO_VECTOR });
      await near("F no embedding", 0.9, { embedding: null });
      await near("G inactive", 0.99, { active: false });
      await near("H wrong trade", 0.99, { primaryTrade: "plumbing" });
      const generator = new FakeCopyGenerator();

      const result = await run(signalId, { generator });

      const rows = await matchRows(signalId);
      expect(rows.map((r) => [r.company_name, r.match_tier, r.match_status])).toEqual([
        ["A high 0.95", "high_priority", "outreach_queued"],
        ["B high 0.90", "high_priority", "outreach_queued"],
        ["I secondary-trade 0.85", "high_priority", "outreach_queued"],
        ["C niche 0.80", "secondary_niche", "detected"],
      ]);
      // Copy exists for outreach_queued rows only; parked niche matches wait for LLM verification.
      expect(rows.map((r) => r.generated_copy !== null)).toEqual([true, true, true, false]);
      expect(rows[0].score).toBeCloseTo(0.95, 4);
      expect(generator.calls).toHaveLength(3);
      // The copy names the required trade the contractor qualifies for, even when matched via secondary_trades.
      const secondary = generator.calls.find((c) => c.companyName.startsWith("I "));
      expect(secondary?.trade).toBe("liquid_cooling");
      expect(result).toMatchObject({ matched: 4, queued: 3, pendingVerification: 1, copyFailures: 0 });
    });

    it("a zero-magnitude (NaN-score) embedding cannot occupy a result slot", async () => {
      // Postgres orders NaN above every number, so without the SQL guard this contractor would sort first,
      // consume the only slot under maxResults=1, and then be discarded — returning no match at all.
      const signalId = await insertSignal(pool);
      await insertContractorNear(pool, signalId, { name: "Zero vector", milesFromSignal: 5, embedding: ZERO_VECTOR });
      await insertContractorNear(pool, signalId, { name: "Real match", milesFromSignal: 5, embedding: vectorWithCosine(0.9) });

      await run(signalId, { config: { ...defaults, maxResults: 1 } });

      expect((await matchRows(signalId)).map((r) => r.company_name)).toEqual(["Real match"]);
    });

    it("respects MATCH_MAX_RESULTS, keeping the best-scoring contractors", async () => {
      const signalId = await insertSignal(pool);
      for (const [name, cosine] of [["low", 0.83], ["mid", 0.9], ["top", 0.97]] as const) {
        await insertContractorNear(pool, signalId, { name, milesFromSignal: 10, embedding: vectorWithCosine(cosine) });
      }

      await run(signalId, { config: { ...defaults, maxResults: 2 } });

      expect((await matchRows(signalId)).map((r) => r.company_name)).toEqual(["top", "mid"]);
    });
  });

  describe("idempotency and failure handling", () => {
    it("re-running a signal creates no duplicates and does not regenerate copy", async () => {
      const signalId = await insertSignal(pool);
      await insertContractorNear(pool, signalId, { name: "One", milesFromSignal: 10 });
      await insertContractorNear(pool, signalId, { name: "Two", milesFromSignal: 30 });
      const first = new FakeCopyGenerator();
      const second = new FakeCopyGenerator();

      await run(signalId, { generator: first });
      const rerun = await run(signalId, { generator: second });

      expect(first.calls).toHaveLength(2);
      expect(second.calls).toHaveLength(0);
      expect(await matchRows(signalId)).toHaveLength(2);
      expect(rerun).toMatchObject({ matched: 0, alreadyProcessed: 2 });
    });

    it("keeps a match as 'detected' when its copy fails, without losing the other contractors", async () => {
      const signalId = await insertSignal(pool);
      await insertContractorNear(pool, signalId, { name: "Good Co", milesFromSignal: 10, embedding: vectorWithCosine(0.92) });
      await insertContractorNear(pool, signalId, { name: "Flaky Co", milesFromSignal: 10, embedding: vectorWithCosine(0.9) });
      const generator = new FakeCopyGenerator();
      generator.failFor.add("Flaky Co");

      const result = await run(signalId, { generator });

      const rows = await matchRows(signalId);
      expect(rows.map((r) => [r.company_name, r.match_status])).toEqual([
        ["Good Co", "outreach_queued"],
        ["Flaky Co", "detected"],
      ]);
      expect(rows[1].generated_copy).toBeNull();
      expect(result).toMatchObject({ queued: 1, copyFailures: 1 });
    });

    it("a re-run retries only the failed copy and upgrades that row", async () => {
      const signalId = await insertSignal(pool);
      await insertContractorNear(pool, signalId, { name: "Good Co", milesFromSignal: 10, embedding: vectorWithCosine(0.92) });
      await insertContractorNear(pool, signalId, { name: "Flaky Co", milesFromSignal: 10, embedding: vectorWithCosine(0.9) });
      const failing = new FakeCopyGenerator();
      failing.failFor.add("Flaky Co");
      await run(signalId, { generator: failing });

      const healthy = new FakeCopyGenerator();
      await run(signalId, { generator: healthy });

      expect(healthy.calls.map((c) => c.companyName)).toEqual(["Flaky Co"]);
      const rows = await matchRows(signalId);
      expect(rows.map((r) => r.match_status)).toEqual(["outreach_queued", "outreach_queued"]);
      expect(rows.every((r) => r.generated_copy)).toBe(true);
    });

    it("never overwrites a row that has already moved past 'detected'", async () => {
      const signalId = await insertSignal(pool);
      await insertContractorNear(pool, signalId, { name: "Replied Co", milesFromSignal: 10 });
      await run(signalId);
      await pool.query("UPDATE matched_opportunities SET match_status = 'replied', generated_copy = 'ORIGINAL' WHERE signal_id = $1", [
        signalId,
      ]);
      const generator = new FakeCopyGenerator();

      await run(signalId, { generator });

      const rows = await matchRows(signalId);
      expect(rows[0]).toMatchObject({ match_status: "replied", generated_copy: "ORIGINAL" });
      expect(generator.calls).toHaveLength(0);
    });
  });

  describe("embedding-space guard — never scores vectors from different spaces", () => {
    const otherModel = { model: "text-embedding-3-large", canonicalWeight: ACTIVE_SPACE.canonicalWeight };
    const otherWeight = { model: ACTIVE_SPACE.model, canonicalWeight: 0.8 };

    it("skips contractors with no provenance, a different model, or a different weight — and counts them", async () => {
      const signalId = await insertSignal(pool);
      await insertContractorNear(pool, signalId, { name: "Current", milesFromSignal: 5 });
      // All three would outscore "Current" if they were compared.
      const strong = vectorWithCosine(0.99);
      await insertContractorNear(pool, signalId, { name: "Legacy", milesFromSignal: 6, embedding: strong, space: null });
      await insertContractorNear(pool, signalId, { name: "Other model", milesFromSignal: 7, embedding: strong, space: otherModel });
      await insertContractorNear(pool, signalId, { name: "Other weight", milesFromSignal: 8, embedding: strong, space: otherWeight });
      const { messages, logger } = recordingLogger();

      const result = await run(signalId, { logger });

      expect((await matchRows(signalId)).map((r) => r.company_name)).toEqual(["Current"]);
      expect(result).toMatchObject({ status: "success", matched: 1, staleContractorsSkipped: 3 });
      expect(messages).toContain("Skipped vectors outside the active embedding space; run `npm run embeddings:reembed`");
    });

    it("counts only contractors that would otherwise have qualified", async () => {
      const signalId = await insertSignal(pool);
      // Stale, but out of radius / wrong trade / inactive: not a skipped match, so not counted.
      await insertContractorNear(pool, signalId, { name: "Far", milesFromSignal: 150, space: null });
      await insertContractorNear(pool, signalId, { name: "Wrong trade", milesFromSignal: 5, primaryTrade: "roofing", space: null });
      await insertContractorNear(pool, signalId, { name: "Inactive", milesFromSignal: 5, active: false, space: null });

      const result = await run(signalId);

      expect(result).toMatchObject({ matched: 0, staleContractorsSkipped: 0 });
    });

    it("matches a skipped contractor once it is brought into the active space", async () => {
      const signalId = await insertSignal(pool);
      const contractorId = await insertContractorNear(pool, signalId, { name: "Late", milesFromSignal: 5, space: null });
      expect(await run(signalId)).toMatchObject({ matched: 0, staleContractorsSkipped: 1 });

      // What `npm run embeddings:reembed` does for this row: a vector written with current provenance.
      await pool.query(
        `UPDATE contractors SET embedding = embedding, embedding_model = $1, embedding_canonical_weight = $2,
                embedded_at = clock_timestamp() WHERE id = $3`,
        [ACTIVE_SPACE.model, ACTIVE_SPACE.canonicalWeight, contractorId],
      );

      expect(await run(signalId)).toMatchObject({ matched: 1, staleContractorsSkipped: 0 });
    });

    it("refuses to match a signal whose own vector is outside the active space", async () => {
      const signalId = await insertSignal(pool, { space: otherModel });
      await insertContractorNear(pool, signalId, { milesFromSignal: 5 });

      const failure = await run(signalId).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(SignalNotReadyError);
      expect((failure as Error).message).toMatch(/text-embedding-3-large .* not the active space text-embedding-3-small/);
      expect((failure as Error).message).toContain("npm run embeddings:reembed");
      expect(await matchRows(signalId)).toHaveLength(0);
    });

    it("refuses a legacy signal with no provenance", async () => {
      const signalId = await insertSignal(pool, { space: null });

      await expect(run(signalId)).rejects.toThrow(/no recorded space/);
    });

    it("follows the configured space: the same rows match when the active space is theirs", async () => {
      const signalId = await insertSignal(pool, { space: otherModel });
      await insertContractorNear(pool, signalId, { name: "Large-model Co", milesFromSignal: 5, space: otherModel });
      await insertContractorNear(pool, signalId, { name: "Small-model Co", milesFromSignal: 6 });

      const result = await run(signalId, { config: { ...defaults, embeddingSpace: otherModel } });

      expect((await matchRows(signalId)).map((r) => r.company_name)).toEqual(["Large-model Co"]);
      expect(result).toMatchObject({ staleContractorsSkipped: 1 });
    });

    it("skips stale policies and stale contractors on the regulatory-notice path", async () => {
      const signalId = await insertSignal(pool, { visible: false });
      await insertContractorNear(pool, signalId, { name: "Notified", milesFromSignal: 300, bearingDegrees: 270 });
      await insertContractorNear(pool, signalId, { name: "Legacy vector", milesFromSignal: 310, bearingDegrees: 270, space: null });
      await insertPolicy(pool, { code: "CURRENT_POLICY" });
      await insertPolicy(pool, { code: "LEGACY_POLICY", space: null });
      const generator = new FakeCopyGenerator();

      const result = await run(signalId, { generator });

      expect((await matchRows(signalId)).map((r) => [r.company_name, r.disclosure_mode])).toEqual([["Notified", "policy_only"]]);
      expect(generator.callsFor("policy_only").map((call) => call.policyCode)).toEqual(["CURRENT_POLICY"]);
      expect(result).toMatchObject({ policyNotices: 1, stalePoliciesSkipped: 1 });
    });

    it("sends no notice when the only relevant policy is stale, however similar it looks", async () => {
      const signalId = await insertSignal(pool, { visible: false });
      await insertContractorNear(pool, signalId, { name: "Would match", milesFromSignal: 300, bearingDegrees: 270 });
      // Identical to the contractor's vector: cosine 1.0 if it were ever compared.
      await insertPolicy(pool, { code: "LEGACY_ONLY", embedding: vectorWithCosine(0.9), space: null });

      const result = await run(signalId);

      expect(await matchRows(signalId)).toHaveLength(0);
      expect(result).toMatchObject({ policyNotices: 0, stalePoliciesSkipped: 1 });
    });
  });

  describe("error classification", () => {
    it("throws SignalNotFoundError for an unknown signal id", async () => {
      await expect(run("00000000-0000-4000-8000-000000000000")).rejects.toBeInstanceOf(SignalNotFoundError);
    });

    it("throws SignalNotReadyError when the signal has no embedding yet", async () => {
      const signalId = await insertSignal(pool, { embedding: null });
      await expect(run(signalId)).rejects.toBeInstanceOf(SignalNotReadyError);
    });

    it("rejects a malformed signal id before touching the database", async () => {
      await expect(run("not-a-uuid")).rejects.toThrow();
    });
  });
});
