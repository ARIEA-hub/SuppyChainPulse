/**
 * The calibration ledger (migration 0010 + lib/pipeline/calibrations.ts), and the verification rows
 * it sits beside (migration 0011).
 *
 * The point of the ledger is that a threshold change is deliberate and attributable, so most of
 * these tests are about what cannot be done quietly: editing a measurement, re-deciding a decision,
 * deleting a record, or having two calibrations in force at once.
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { silentLogger } from "@/lib/logger";
import {
  activeCalibration,
  approveCalibration,
  calibrationDrift,
  listCalibrations,
  recordProposedCalibration,
  rejectCalibration,
} from "@/lib/pipeline/calibrations";
import { buildCalibrationReport, type ScoredPair } from "@/lib/pipeline/calibration-run";
import { loadPipelineConfig } from "@/lib/pipeline/config";
import { executeSignalPipeline } from "@/lib/pipeline/matcher";
import {
  ACTIVE_SPACE,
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

function report(options: { configuredThreshold?: number; model?: string; verdict?: "keep" | "recalibrate" } = {}) {
  const scored: ScoredPair[] = [
    { id: "tp-a", score: 0.95, match: true, difficulty: "hard", correct: true },
    { id: "tp-b", score: 0.8, match: true, difficulty: "hard", correct: true },
    { id: "tn-a", score: 0.6, match: false, difficulty: "hard", correct: true },
    { id: "tn-b", score: 0.3, match: false, difficulty: "easy", correct: true },
  ];
  return buildCalibrationReport(scored, {
    model: options.model ?? ACTIVE_SPACE.model,
    canonicalWeight: ACTIVE_SPACE.canonicalWeight,
    configuredThreshold: options.configuredThreshold ?? 0.78,
  });
}

describe.skipIf(!hasTestDb)("calibration ledger", () => {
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
    // TRUNCATE does not fire the row-level delete guard, so the ledger stays undeletable in normal use.
    await pool.query("TRUNCATE pipeline_calibrations CASCADE");
  });

  describe("recording a sweep", () => {
    it("records it as a proposal, not as the active value", async () => {
      const record = await recordProposedCalibration(pool, report());

      expect(record).toMatchObject({ status: "proposed", verdict: "keep", configuredThreshold: 0.78, pairs: 4 });
      expect(record.approvedBy).toBeNull();
      expect(await activeCalibration(pool, ACTIVE_SPACE)).toBeNull();
    });

    it("keeps the whole report, so every pair's score survives without re-embedding", async () => {
      const record = await recordProposedCalibration(pool, report());

      const { rows } = await pool.query<{ report: { scores: unknown[] } }>(
        "SELECT report FROM pipeline_calibrations WHERE id = $1",
        [record.id],
      );
      expect(rows[0].report.scores).toHaveLength(4);
    });

    it("counts the hard pairs separately, because those decide the cutoff", async () => {
      const record = await recordProposedCalibration(pool, report());

      expect(record.pairs).toBe(4);
      expect(record.hardPairs).toBe(3);
    });
  });

  describe("approval", () => {
    it("promotes one calibration and supersedes the previous one, with no gap", async () => {
      const first = await recordProposedCalibration(pool, report({ configuredThreshold: 0.78 }));
      await approveCalibration(pool, first.id, "Amit S.", "validated on live embeddings");
      const second = await recordProposedCalibration(pool, report({ configuredThreshold: 0.8 }));

      const promoted = await approveCalibration(pool, second.id, "Amit S.");

      expect(promoted.status).toBe("approved");
      const active = await activeCalibration(pool, ACTIVE_SPACE);
      expect(active?.id).toBe(second.id);
      const { rows } = await pool.query<{ superseded_at: Date | null }>(
        "SELECT superseded_at FROM pipeline_calibrations WHERE id = $1",
        [first.id],
      );
      expect(rows[0].superseded_at).not.toBeNull();
    });

    it("refuses an unattributed approval", async () => {
      const record = await recordProposedCalibration(pool, report());

      await expect(approveCalibration(pool, record.id, "  ")).rejects.toThrow(/approver must be named/);
    });

    it("refuses to approve or re-decide twice", async () => {
      const record = await recordProposedCalibration(pool, report());
      await approveCalibration(pool, record.id, "Amit S.");

      await expect(approveCalibration(pool, record.id, "Someone Else")).rejects.toThrow(/already approved/);
      await expect(
        pool.query("UPDATE pipeline_calibrations SET status = 'rejected' WHERE id = $1", [record.id]),
      ).rejects.toThrow(/already approved/);
    });

    it("records a rejection with who rejected it", async () => {
      const record = await recordProposedCalibration(pool, report());

      const rejected = await rejectCalibration(pool, record.id, "Amit S.", "golden set needs more hard negatives");

      expect(rejected.status).toBe("rejected");
      expect(rejected.note).toMatch(/rejected by Amit S\./);
      expect(await activeCalibration(pool, ACTIVE_SPACE)).toBeNull();
    });

    it("keeps one calibration per embedding space, but spaces are independent", async () => {
      const here = await recordProposedCalibration(pool, report());
      const elsewhere = await recordProposedCalibration(pool, report({ model: "text-embedding-3-large" }));
      await approveCalibration(pool, here.id, "Amit S.");
      await approveCalibration(pool, elsewhere.id, "Amit S.");

      expect((await activeCalibration(pool, ACTIVE_SPACE))?.id).toBe(here.id);
      expect(
        (await activeCalibration(pool, { model: "text-embedding-3-large", canonicalWeight: ACTIVE_SPACE.canonicalWeight }))?.id,
      ).toBe(elsewhere.id);
    });
  });

  describe("immutability", () => {
    it("refuses to edit a measurement after the fact", async () => {
      const record = await recordProposedCalibration(pool, report());

      await expect(
        // The fixture already scores F1 = 1.0, so a real edit must change the value.
        pool.query("UPDATE pipeline_calibrations SET configured_f1 = 0.5 WHERE id = $1", [record.id]),
      ).rejects.toThrow(/immutable/);
      await expect(
        pool.query("UPDATE pipeline_calibrations SET report = '{}'::jsonb WHERE id = $1", [record.id]),
      ).rejects.toThrow(/immutable/);
    });

    it("refuses deletion: a ledger is rejected from, not erased", async () => {
      const record = await recordProposedCalibration(pool, report());

      await expect(pool.query("DELETE FROM pipeline_calibrations WHERE id = $1", [record.id])).rejects.toThrow(
        /cannot be deleted/,
      );
    });
  });

  describe("drift against the configured threshold", () => {
    it("reports unvalidated when nothing has been approved", async () => {
      expect(await calibrationDrift(pool, config)).toMatchObject({ status: "unvalidated", active: null });
    });

    it("reports aligned when the approved threshold matches the configuration", async () => {
      const record = await recordProposedCalibration(pool, report({ configuredThreshold: config.matchThreshold }));
      await approveCalibration(pool, record.id, "Amit S.");

      expect((await calibrationDrift(pool, config)).status).toBe("aligned");
    });

    it("reports drift when the environment variable was changed outside the ledger", async () => {
      const record = await recordProposedCalibration(pool, report({ configuredThreshold: 0.84 }));
      await approveCalibration(pool, record.id, "Amit S.");

      const drift = await calibrationDrift(pool, config);
      expect(drift.status).toBe("drifted");
      expect(drift.active?.configuredThreshold).toBe(0.84);
    });
  });

  describe("matches point back at the calibration that scored them", () => {
    it("stamps calibration_id when one is approved, and leaves it null when none is", async () => {
      const signalId = await insertSignal(pool);
      await insertContractorNear(pool, signalId, { milesFromSignal: 5, embedding: vectorWithCosine(0.95) });

      await executeSignalPipeline({ signalId }, { pool, copyGenerator: new FakeCopyGenerator(), config, logger: silentLogger });
      const before = await pool.query<{ calibration_id: string | null }>(
        "SELECT calibration_id FROM matched_opportunities WHERE signal_id = $1",
        [signalId],
      );
      // Honest answer for a run with no approved calibration: the threshold was unvalidated.
      expect(before.rows[0].calibration_id).toBeNull();

      const record = await recordProposedCalibration(pool, report({ configuredThreshold: config.matchThreshold }));
      await approveCalibration(pool, record.id, "Amit S.");
      await pool.query("DELETE FROM matched_opportunities WHERE signal_id = $1", [signalId]);
      await executeSignalPipeline({ signalId }, { pool, copyGenerator: new FakeCopyGenerator(), config, logger: silentLogger });

      const after = await pool.query<{ calibration_id: string | null }>(
        "SELECT calibration_id FROM matched_opportunities WHERE signal_id = $1",
        [signalId],
      );
      expect(after.rows[0].calibration_id).toBe(record.id);
    });

    it("refuses to delete a calibration a match still references", async () => {
      const signalId = await insertSignal(pool);
      await insertContractorNear(pool, signalId, { milesFromSignal: 5, embedding: vectorWithCosine(0.95) });
      const record = await recordProposedCalibration(pool, report({ configuredThreshold: config.matchThreshold }));
      await approveCalibration(pool, record.id, "Amit S.");
      await executeSignalPipeline({ signalId }, { pool, copyGenerator: new FakeCopyGenerator(), config, logger: silentLogger });

      // The immutability trigger speaks first; the foreign key is the second line of defence.
      await expect(pool.query("DELETE FROM pipeline_calibrations WHERE id = $1", [record.id])).rejects.toThrow();
    });
  });

  describe("listing", () => {
    it("returns newest first and filters by status", async () => {
      const first = await recordProposedCalibration(pool, report());
      const second = await recordProposedCalibration(pool, report({ configuredThreshold: 0.8 }));
      await approveCalibration(pool, second.id, "Amit S.");

      const all = await listCalibrations(pool);
      expect(all.map((record) => record.id)).toEqual([second.id, first.id]);
      expect((await listCalibrations(pool, { status: "proposed" })).map((record) => record.id)).toEqual([first.id]);
    });
  });
});
