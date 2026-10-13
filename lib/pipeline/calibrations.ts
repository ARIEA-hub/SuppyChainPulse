/**
 * The calibration ledger: every threshold sweep recorded, promotion deliberate.
 *
 * `VECTOR_MATCH_THRESHOLD` decides who gets contacted, and it is only meaningful for the embedding
 * space it was fitted in. Keeping it solely in an environment variable left two questions
 * unanswerable — on what data was this value chosen, and which value scored a given historical
 * match — so a sweep now writes a `proposed` row here and a human promotes it with `approve`.
 *
 * What this is NOT: a mechanism for the system to move its own threshold. An automated promotion
 * loop would be judged against a golden dataset that is human judgement and does not update itself,
 * leaving nothing outside the loop to check it. `approve` requires a named approver for the same
 * reason a cleared sanctions review does.
 *
 * Reading the active row is one indexed lookup, so the matcher can stamp `calibration_id` on every
 * row it writes without a per-match cost.
 */
import type { Pool, PoolClient } from "pg";
import { storedWeight } from "@/lib/embeddings/provenance";
import type { CalibrationReport } from "@/lib/pipeline/calibration-run";

export type CalibrationStatus = "proposed" | "approved" | "rejected";

export interface CalibrationRecord {
  id: string;
  createdAt: Date;
  embeddingModel: string;
  embeddingCanonicalWeight: number;
  pairs: number;
  hardPairs: number;
  configuredThreshold: number;
  configuredF1: number;
  optimumThreshold: number;
  optimumF1: number;
  optimumLowerExclusive: number;
  optimumUpperInclusive: number;
  verdict: "keep" | "recalibrate";
  status: CalibrationStatus;
  approvedBy: string | null;
  approvedAt: Date | null;
  supersededAt: Date | null;
  note: string | null;
}

type Queryable = Pick<Pool | PoolClient, "query">;

interface Row {
  id: string;
  created_at: Date;
  embedding_model: string;
  embedding_canonical_weight: string;
  pairs: number;
  hard_pairs: number;
  configured_threshold: string;
  configured_f1: string;
  optimum_threshold: string;
  optimum_f1: string;
  optimum_lower_exclusive: string;
  optimum_upper_inclusive: string;
  verdict: "keep" | "recalibrate";
  status: CalibrationStatus;
  approved_by: string | null;
  approved_at: Date | null;
  superseded_at: Date | null;
  note: string | null;
}

const SELECT_COLUMNS = `id, created_at, embedding_model, embedding_canonical_weight, pairs, hard_pairs,
  configured_threshold, configured_f1, optimum_threshold, optimum_f1,
  optimum_lower_exclusive, optimum_upper_inclusive, verdict, status, approved_by, approved_at,
  superseded_at, note`;

function toRecord(row: Row): CalibrationRecord {
  return {
    id: row.id,
    createdAt: row.created_at,
    embeddingModel: row.embedding_model,
    embeddingCanonicalWeight: Number(row.embedding_canonical_weight),
    pairs: row.pairs,
    hardPairs: row.hard_pairs,
    configuredThreshold: Number(row.configured_threshold),
    configuredF1: Number(row.configured_f1),
    optimumThreshold: Number(row.optimum_threshold),
    optimumF1: Number(row.optimum_f1),
    optimumLowerExclusive: Number(row.optimum_lower_exclusive),
    optimumUpperInclusive: Number(row.optimum_upper_inclusive),
    verdict: row.verdict,
    status: row.status,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at,
    supersededAt: row.superseded_at,
    note: row.note,
  };
}

/** The band endpoints can be -1 (no score below the cut); clamp to what the column accepts. */
function clampScore(value: number): number {
  return Math.min(1, Math.max(-1, value));
}

/**
 * Record a sweep as `proposed`. The whole report is stored as JSON alongside the summary columns, so
 * every pair's score survives for later re-analysis without re-spending on embeddings.
 */
export async function recordProposedCalibration(
  db: Queryable,
  report: CalibrationReport,
  options: { note?: string } = {},
): Promise<CalibrationRecord> {
  const { rows } = await db.query<Row>(
    `INSERT INTO pipeline_calibrations
       (embedding_model, embedding_canonical_weight, pairs, hard_pairs,
        configured_threshold, configured_f1, configured_precision, configured_recall,
        optimum_threshold, optimum_f1, optimum_lower_exclusive, optimum_upper_inclusive,
        verdict, report, note)
     VALUES ($1, $2::numeric, $3, $4, $5::numeric, $6::numeric, $7::numeric, $8::numeric,
             $9::numeric, $10::numeric, $11::numeric, $12::numeric, $13, $14::jsonb, $15)
     RETURNING ${SELECT_COLUMNS}`,
    [
      report.model,
      storedWeight(report.canonicalWeight),
      report.pairs,
      report.scores.filter((score) => score.difficulty === "hard").length,
      clampScore(report.configuredThreshold),
      report.configured.f1,
      report.configured.precision,
      report.configured.recall,
      clampScore(report.optimum.threshold),
      report.optimum.f1,
      clampScore(report.optimum.lowerExclusive),
      clampScore(report.optimum.upperInclusive),
      report.verdict,
      JSON.stringify(report),
      options.note ?? null,
    ],
  );
  return toRecord(rows[0]);
}

/**
 * Promote a proposal. Supersedes whatever was in force for the same embedding space, inside one
 * statement in the database, so there is never a moment with two active calibrations or none.
 */
export async function approveCalibration(
  db: Queryable,
  calibrationId: string,
  approvedBy: string,
  note?: string,
): Promise<CalibrationRecord> {
  const { rows } = await db.query<Row>(
    `SELECT ${SELECT_COLUMNS} FROM approve_calibration($1::uuid, $2, $3)`,
    [calibrationId, approvedBy, note ?? null],
  );
  return toRecord(rows[0]);
}

export async function rejectCalibration(
  db: Queryable,
  calibrationId: string,
  rejectedBy: string,
  note?: string,
): Promise<CalibrationRecord> {
  const { rows } = await db.query<Row>(
    `SELECT ${SELECT_COLUMNS} FROM reject_calibration($1::uuid, $2, $3)`,
    [calibrationId, rejectedBy, note ?? null],
  );
  return toRecord(rows[0]);
}

/** The calibration in force for an embedding space, or null when none has been approved yet. */
export async function activeCalibration(
  db: Queryable,
  space: { model: string; canonicalWeight: number },
): Promise<CalibrationRecord | null> {
  const { rows } = await db.query<Row>(
    `SELECT ${SELECT_COLUMNS} FROM active_calibration($1, $2::numeric) WHERE id IS NOT NULL`,
    [space.model, storedWeight(space.canonicalWeight)],
  );
  return rows.length === 0 ? null : toRecord(rows[0]);
}

export async function listCalibrations(
  db: Queryable,
  options: { status?: CalibrationStatus; limit?: number } = {},
): Promise<CalibrationRecord[]> {
  const { rows } = await db.query<Row>(
    `SELECT ${SELECT_COLUMNS}
       FROM pipeline_calibrations
      WHERE ($1::text IS NULL OR status = $1)
      ORDER BY created_at DESC
      LIMIT $2`,
    [options.status ?? null, options.limit ?? 50],
  );
  return rows.map(toRecord);
}

/**
 * Whether the threshold the pipeline is configured with matches the one that was approved.
 *
 * A drift here means the environment variable was edited without going through the ledger, which is
 * exactly the situation the ledger exists to make visible.
 */
export async function calibrationDrift(
  db: Queryable,
  config: { matchThreshold: number; embeddingSpace: { model: string; canonicalWeight: number } },
): Promise<{ status: "unvalidated" | "aligned" | "drifted"; active: CalibrationRecord | null }> {
  const active = await activeCalibration(db, config.embeddingSpace);
  if (active === null) return { status: "unvalidated", active: null };
  const aligned = Math.abs(active.configuredThreshold - config.matchThreshold) < 1e-9;
  return { status: aligned ? "aligned" : "drifted", active };
}
