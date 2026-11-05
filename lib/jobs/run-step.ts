/**
 * One unit of scheduled work, with its heartbeat.
 *
 * Every step follows the same three beats, and the order is the point:
 *
 *   1. record the attempt, *before* any work — so a step that dies mid-run leaves an attempt fresher
 *      than its last success, which is the signature of a job that crashes;
 *   2. do the work;
 *   3. record success with counts, or record the failure with its message and rethrow nothing.
 *
 * A failing step does not throw out of here. It returns `ok: false`, so that one dead register does
 * not stop the others from being polled — but it is never swallowed: the failure is written to the
 * heartbeat table, logged at error level, and returned for the caller to turn into a failed job.
 * "Keep going" and "say nothing" are different, and only the first is allowed.
 */
import type { Pool } from "pg";
import { describeError, recordAttempt, recordFailure, recordSuccess } from "@/lib/jobs/heartbeat";
import type { Logger } from "@/lib/logger";

/** Counts and flags only. A heartbeat is read by dashboards, so it never carries content. */
export type StepDetail = Record<string, number | string | boolean>;

export interface StepOutcome {
  job: string;
  ok: boolean;
  detail: StepDetail | null;
  error: string | null;
}

export async function runStep(
  pool: Pool,
  job: string,
  logger: Logger,
  work: () => Promise<StepDetail>,
): Promise<StepOutcome> {
  // If even the attempt cannot be recorded the database is unreachable, nothing below could be
  // trusted to report, and the right outcome is an exception — loud, and the job fails.
  await recordAttempt(pool, job);

  let detail: StepDetail;
  try {
    detail = await work();
  } catch (error) {
    const message = describeError(error);
    logger.error("Scheduled step failed", { job, error: message });
    try {
      await recordFailure(pool, job, error);
    } catch (heartbeatError) {
      // The step failed *and* the failure could not be written down. Say both, loudly.
      logger.error("Could not record the failure heartbeat", { job, error: describeError(heartbeatError) });
    }
    return { job, ok: false, detail: null, error: message };
  }

  await recordSuccess(pool, job, detail);
  logger.info("Scheduled step succeeded", { job, ...detail });
  return { job, ok: true, detail, error: null };
}

/** Thrown after a run in which at least one step failed, so the queue marks the job failed. */
export class ScheduledStepsFailedError extends Error {
  readonly failed: StepOutcome[];
  constructor(failed: readonly StepOutcome[]) {
    super(`${failed.length} scheduled step(s) failed: ${failed.map((step) => `${step.job} (${step.error})`).join("; ")}`);
    this.name = "ScheduledStepsFailedError";
    this.failed = [...failed];
  }
}

export function assertNoFailedSteps(steps: readonly StepOutcome[]): void {
  const failed = steps.filter((step) => !step.ok);
  if (failed.length > 0) throw new ScheduledStepsFailedError(failed);
}
