/**
 * Holding high-scoring matches for verification (migration 0012).
 *
 * The 13 Oct 2026 calibration showed the embedding's blind spot: an auto-body shop scored 0.9422
 * against structural welding, a residential HVAC firm 0.9401 against a data hall, a residential
 * roofer 0.9352 against a warehouse re-roof. All three outrank most true positives, so the threshold
 * cannot separate them. These tests pin the behaviour that replaces it.
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { silentLogger } from "@/lib/logger";
import { loadPipelineConfig } from "@/lib/pipeline/config";
import { executeSignalPipeline, isHeldForVerification } from "@/lib/pipeline/matcher";
import { DEFAULT_VERIFICATION_MODEL, fetchPendingVerifications } from "@/lib/pipeline/verification";
import {
  compliantOutreach,
  createTestPool,
  FakeCopyGenerator,
  hasTestDb,
  insertContractorNear,
  insertSignal,
  resetSchema,
  TEST_OUTREACH_ENV,
  truncateAll,
  vectorWithCosine,
} from "../helpers/db";

describe("isHeldForVerification", () => {
  it("holds a high-priority match whose capability carries a setting marker", () => {
    expect(isHeldForVerification("high_priority", "residential", null)).toBe(true);
  });

  it("releases it only on a qualified verdict", () => {
    expect(isHeldForVerification("high_priority", "residential", "qualified")).toBe(false);
    expect(isHeldForVerification("high_priority", "residential", "not_qualified")).toBe(true);
    // Uncertain is not permission: it is the verifier declining to decide.
    expect(isHeldForVerification("high_priority", "residential", "uncertain")).toBe(true);
  });

  it("leaves unmarked contractors and the secondary band alone", () => {
    expect(isHeldForVerification("high_priority", null, null)).toBe(false);
    // The band already waits for verification by being 'detected'; holding is about the high tier.
    expect(isHeldForVerification("secondary_niche", "residential", null)).toBe(false);
  });
});

describe.skipIf(!hasTestDb)("high-band verification holds", () => {
  let pool: Pool;
  const config = loadPipelineConfig(TEST_OUTREACH_ENV);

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

  /** A contractor scoring well above the high threshold, with the capability text under test. */
  async function highScorer(signalId: string, capability: string | null, miles = 5): Promise<string> {
    const contractorId = await insertContractorNear(pool, signalId, {
      milesFromSignal: miles,
      embedding: vectorWithCosine(0.95),
    });
    await pool.query("UPDATE contractors SET capabilities_summary = $2 WHERE id = $1", [contractorId, capability]);
    return contractorId;
  }

  const run = () =>
    executeSignalPipeline(
      { signalId: currentSignal },
      { pool, copyGenerator: generator, config, logger: silentLogger },
    );

  let currentSignal: string;
  let generator: FakeCopyGenerator;

  beforeEach(async () => {
    currentSignal = await insertSignal(pool);
    generator = new FakeCopyGenerator();
  });

  describe("the marker test", () => {
    it("finds the longest, most specific marker", async () => {
      const { rows } = await pool.query<{ marker: string | null }>(
        `SELECT capability_risk_marker($1) AS marker`,
        ["Landscape irrigation and garden hardscaping"],
      );
      expect(rows[0].marker).toBe("landscape irrigation");
    });

    it("is null for industrial capability, and for none at all", async () => {
      const { rows } = await pool.query<{ a: string | null; b: string | null }>(
        `SELECT capability_risk_marker($1) AS a, capability_risk_marker(NULL) AS b`,
        ["Commercial roofing, TPO and modified bitumen"],
      );
      expect(rows[0].a).toBeNull();
      expect(rows[0].b).toBeNull();
    });

    it("catches each of the three failures the calibration exposed", async () => {
      const capabilities = [
        "Automotive body shop welding and panel repair",
        "Residential heat-pump installs",
        "Residential shingle roofing and gutter repair",
      ];
      for (const capability of capabilities) {
        const { rows } = await pool.query<{ marker: string | null }>("SELECT capability_risk_marker($1) AS marker", [
          capability,
        ]);
        expect(rows[0].marker).not.toBeNull();
      }
    });
  });

  describe("holding", () => {
    it("does not dispatch a 0.95 match to a residential contractor, and says why", async () => {
      await highScorer(currentSignal, "Residential shingle roofing and gutter repair");

      const result = await run();

      expect(result).toMatchObject({ status: "success", matched: 1, queued: 0, heldForVerification: 1 });
      const { rows } = await pool.query<{
        match_status: string;
        match_tier: string;
        held_for_verification: boolean;
        verification_risk_marker: string;
        generated_copy: string | null;
      }>(
        `SELECT match_status, match_tier, held_for_verification, verification_risk_marker, generated_copy
           FROM matched_opportunities`,
      );
      expect(rows[0]).toMatchObject({
        match_status: "detected",
        // The tier is what it scored: holding does not re-label history.
        match_tier: "high_priority",
        held_for_verification: true,
        // The longest marker wins: "residential" is more informative than "shingle" or "gutter".
        verification_risk_marker: "residential",
      });
      expect(rows[0].generated_copy).toBeNull();
    });

    it("spends nothing on copy for a held match", async () => {
      await highScorer(currentSignal, "Automotive body shop welding and panel repair");

      await run();

      expect(generator.calls).toHaveLength(0);
    });

    it("still dispatches an industrial contractor scoring the same", async () => {
      await highScorer(currentSignal, "Commercial roofing, TPO and modified bitumen");

      const result = await run();

      expect(result).toMatchObject({ matched: 1, queued: 1, heldForVerification: 0 });
      expect(generator.calls).toHaveLength(1);
    });

    it("holds nothing when the capability is absent, since there is no marker to find", async () => {
      await highScorer(currentSignal, null);

      expect(await run()).toMatchObject({ queued: 1, heldForVerification: 0 });
    });
  });

  describe("the verification queue", () => {
    it("claims held high scorers, ahead of the secondary band", async () => {
      await highScorer(currentSignal, "Residential heat-pump installs");
      await run();

      const pending = await fetchPendingVerifications(pool, DEFAULT_VERIFICATION_MODEL);

      expect(pending).toHaveLength(1);
      expect(pending[0].cosineScore).toBeGreaterThan(0.82);
    });
  });

  describe("release", () => {
    it("dispatches on the next run once a verdict qualifies it", async () => {
      const contractorId = await highScorer(currentSignal, "Residential heat-pump installs");
      await run();
      const { rows } = await pool.query<{ id: string }>("SELECT id FROM matched_opportunities");

      await pool.query(
        `INSERT INTO match_verifications (match_id, verdict, rationale, model)
         VALUES ($1::uuid, 'qualified', 'Also runs an industrial division; data hall work named explicitly.', $2)`,
        [rows[0].id, DEFAULT_VERIFICATION_MODEL],
      );
      const second = await run();

      expect(second).toMatchObject({ queued: 1, heldForVerification: 0 });
      const after = await pool.query<{ match_status: string; held_for_verification: boolean }>(
        "SELECT match_status, held_for_verification FROM matched_opportunities WHERE contractor_id = $1",
        [contractorId],
      );
      expect(after.rows[0]).toMatchObject({ match_status: "outreach_queued", held_for_verification: false });
    });

    it("keeps holding after a not_qualified verdict", async () => {
      await highScorer(currentSignal, "Residential heat-pump installs");
      await run();
      const { rows } = await pool.query<{ id: string }>("SELECT id FROM matched_opportunities");
      await pool.query(
        `INSERT INTO match_verifications (match_id, verdict, rationale, model)
         VALUES ($1::uuid, 'not_qualified', 'Residential heat pumps only; no commercial capacity stated.', $2)`,
        [rows[0].id, DEFAULT_VERIFICATION_MODEL],
      );

      const second = await run();

      expect(second).toMatchObject({ queued: 0, heldForVerification: 1 });
      const after = await pool.query<{ match_status: string }>("SELECT match_status FROM matched_opportunities");
      expect(after.rows[0].match_status).toBe("detected");
    });

    it("refuses at the database level to queue a held match", async () => {
      const contractorId = await highScorer(currentSignal, "Residential heat-pump installs");
      await run();
      // Give it everything outreach compliance demands, so the only thing left to object is the hold.
      const { token, copy } = await compliantOutreach(pool, contractorId);

      await expect(
        pool.query(
          `UPDATE matched_opportunities
              SET match_status = 'outreach_queued', unsubscribe_token = $1, generated_copy = $2
            WHERE held_for_verification`,
          [token, copy],
        ),
      ).rejects.toMatchObject({ constraint: "held_match_not_dispatched" });
    });

    it("is also caught by outreach compliance, which speaks first", async () => {
      await highScorer(currentSignal, "Residential heat-pump installs");
      await run();

      // Defence in depth: with no token the compliance trigger rejects it before the hold check.
      await expect(
        pool.query("UPDATE matched_opportunities SET match_status = 'outreach_queued' WHERE held_for_verification"),
      ).rejects.toThrow(/outreach compliance/);
    });
  });

  describe("operator view", () => {
    it("lists what is waiting, held ones first", async () => {
      await highScorer(currentSignal, "Residential shingle roofing and gutter repair");
      await run();

      const { rows } = await pool.query<{ held_for_verification: boolean; verification_risk_marker: string }>(
        "SELECT held_for_verification, verification_risk_marker FROM matches_awaiting_verification",
      );
      expect(rows[0]).toMatchObject({ held_for_verification: true, verification_risk_marker: "residential" });
    });
  });
});
