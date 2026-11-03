/**
 * Heartbeats: the one place a scheduled job says it ran.
 *
 * A job that fails every night leaves the same evidence as a job that does not exist, which is
 * nothing, and the person who used to notice by typing the command is gone. These writes are what
 * makes a dead job distinguishable from a quiet one, and `lib/operations/health.ts` is what reads
 * them.
 *
 * Three functions, matching the three things worth knowing:
 *
 *   recordAttempt  the job started. Written *before* the work, so a crash mid-run still leaves a
 *                  fresher attempt than success — the signature of a job that dies.
 *   recordSuccess  the work finished. The only thing that moves `last_success_at`.
 *   recordFailure  the work threw. Keeps the message, counts the streak, and never clears success.
 *
 * Every write is an upsert on the job name, so a job needs no registration to start reporting.
 */
import type { Pool } from "pg";

export interface Heartbeat {
  jobName: string;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  consecutiveFailures: number;
  lastDetail: Record<string, unknown> | null;
}

/** Long enough to carry a stack's first lines, short enough that one bad job cannot bloat a row. */
const MAX_ERROR_LENGTH = 2000;

export const sourcePollJob = (sourceCode: string): string => `poll:${sourceCode}`;
export const AUTO_PROMOTE_JOB = "auto-promote";
export const SEND_DRY_RUN_JOB = "send-dry-run";

export function describeError(error: unknown): string {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return message.length > MAX_ERROR_LENGTH ? `${message.slice(0, MAX_ERROR_LENGTH)}…` : message;
}

export async function recordAttempt(pool: Pool, jobName: string): Promise<void> {
  await pool.query(
    `INSERT INTO job_heartbeats (job_name, last_attempt_at)
     VALUES ($1, clock_timestamp())
     ON CONFLICT (job_name) DO UPDATE
        SET last_attempt_at = clock_timestamp(), updated_at = clock_timestamp()`,
    [jobName],
  );
}

/**
 * `detail` is counts only. A heartbeat is read by dashboards and CLI output, so it must never
 * carry a recipient, a company name or a document body — only how much work was done.
 */
export async function recordSuccess(pool: Pool, jobName: string, detail?: Record<string, number | string | boolean>): Promise<void> {
  await pool.query(
    `INSERT INTO job_heartbeats
       (job_name, last_attempt_at, last_success_at, consecutive_failures, last_detail)
     VALUES ($1, clock_timestamp(), clock_timestamp(), 0, $2::jsonb)
     ON CONFLICT (job_name) DO UPDATE
        SET last_attempt_at = clock_timestamp(),
            last_success_at = clock_timestamp(),
            consecutive_failures = 0,
            last_detail = EXCLUDED.last_detail,
            updated_at = clock_timestamp()`,
    [jobName, detail === undefined ? null : JSON.stringify(detail)],
  );
}

export async function recordFailure(pool: Pool, jobName: string, error: unknown): Promise<void> {
  await pool.query(
    `INSERT INTO job_heartbeats
       (job_name, last_attempt_at, last_error, last_error_at, consecutive_failures)
     VALUES ($1, clock_timestamp(), $2, clock_timestamp(), 1)
     ON CONFLICT (job_name) DO UPDATE
        SET last_attempt_at = clock_timestamp(),
            last_error = EXCLUDED.last_error,
            last_error_at = clock_timestamp(),
            consecutive_failures = job_heartbeats.consecutive_failures + 1,
            updated_at = clock_timestamp()`,
    [jobName, describeError(error)],
  );
}

export async function readHeartbeats(pool: Pool, prefix?: string): Promise<Heartbeat[]> {
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT job_name,
            to_char(last_attempt_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS last_attempt_at,
            to_char(last_success_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS last_success_at,
            last_error,
            to_char(last_error_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS last_error_at,
            consecutive_failures, last_detail
       FROM job_heartbeats
      WHERE ($1::text IS NULL OR job_name LIKE $1 || '%')
      ORDER BY job_name`,
    [prefix ?? null],
  );
  return rows.map((row) => ({
    jobName: row.job_name as string,
    lastAttemptAt: row.last_attempt_at as string | null,
    lastSuccessAt: row.last_success_at as string | null,
    lastError: row.last_error as string | null,
    lastErrorAt: row.last_error_at as string | null,
    consecutiveFailures: Number(row.consecutive_failures),
    lastDetail: row.last_detail as Record<string, unknown> | null,
  }));
}
