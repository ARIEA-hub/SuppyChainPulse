/**
 * Queue definition and job handler for the secondary-niche verification pass.
 *
 * Two job kinds, because a Message Batch is asynchronous by design:
 *
 *   - `submit` claims the pending band and sends one batch, then asks for a `collect` job.
 *   - `collect` reads a finished batch and records its verdicts; a batch still running asks to be
 *     collected again later rather than holding a worker slot open.
 *
 * The handler returns what to enqueue next instead of enqueueing it itself, so the whole flow is
 * testable without Redis: the worker wires the follow-up, the tests assert on it.
 */
import { Queue, UnrecoverableError, type JobsOptions } from "bullmq";
import type IORedis from "ioredis";
import type { Pool } from "pg";
import { consoleLogger, type Logger } from "@/lib/logger";
import {
  collectVerificationBatch,
  submitVerificationBatch,
  type CollectResult,
  type VerificationClient,
} from "@/lib/pipeline/verification";

export const SECONDARY_VERIFICATION_QUEUE = "secondary-verification";

export type VerificationJob = { kind: "submit"; limit?: number } | { kind: "collect"; batchId: string };

/** How long to wait before looking at a batch again. Batches usually finish well inside an hour. */
export const COLLECT_DELAY_MS = 5 * 60 * 1000;

export const VERIFICATION_JOB_OPTIONS: JobsOptions = {
  attempts: 5,
  backoff: { type: "exponential", delay: 30_000 },
  removeOnComplete: { age: 24 * 60 * 60, count: 500 },
  removeOnFail: { age: 7 * 24 * 60 * 60 },
};

export interface VerificationJobResult {
  kind: "submit" | "collect";
  batchId: string | null;
  submitted?: number;
  collected?: CollectResult;
  /** What the caller should enqueue next, if anything. */
  next?: { job: VerificationJob; delayMs: number };
}

export interface VerificationJobDeps {
  pool: Pool;
  client: VerificationClient;
  logger?: Logger;
  /** Matches claimed per batch. */
  limit?: number;
}

export function createSecondaryVerificationQueue(connection: IORedis): Queue<VerificationJob, VerificationJobResult> {
  return new Queue<VerificationJob, VerificationJobResult>(SECONDARY_VERIFICATION_QUEUE, {
    connection,
    defaultJobOptions: VERIFICATION_JOB_OPTIONS,
  });
}

/** Ask for one verification pass. The job id collapses duplicate requests within the retention window. */
export async function enqueueVerificationPass(
  queue: Queue<VerificationJob, VerificationJobResult>,
  options: { limit?: number; key?: string } = {},
): Promise<{ jobId: string }> {
  const job = await queue.add(
    "submit",
    { kind: "submit", limit: options.limit },
    { jobId: `verify-submit-${options.key ?? new Date().toISOString().slice(0, 13)}` },
  );
  return { jobId: String(job.id) };
}

export async function handleVerificationJob(
  data: VerificationJob,
  deps: VerificationJobDeps,
): Promise<VerificationJobResult> {
  const logger = deps.logger ?? consoleLogger;

  if (data.kind === "submit") {
    const result = await submitVerificationBatch(deps.pool, deps.client, { limit: data.limit ?? deps.limit });
    if (result.batchId === null) {
      logger.info("No secondary-niche matches awaiting verification", { model: deps.client.model });
      return { kind: "submit", batchId: null, submitted: 0 };
    }
    logger.info("Verification batch submitted", {
      batchId: result.batchId,
      submitted: result.submitted,
      model: deps.client.model,
    });
    return {
      kind: "submit",
      batchId: result.batchId,
      submitted: result.submitted,
      next: { job: { kind: "collect", batchId: result.batchId }, delayMs: COLLECT_DELAY_MS },
    };
  }

  if (!data.batchId) {
    // A malformed job cannot be fixed by retrying it.
    throw new UnrecoverableError("collect job is missing batchId");
  }

  const collected = await collectVerificationBatch(deps.pool, deps.client, data.batchId);
  if (collected.status === "pending") {
    logger.info("Verification batch still processing", { batchId: data.batchId });
    return {
      kind: "collect",
      batchId: data.batchId,
      collected,
      next: { job: { kind: "collect", batchId: data.batchId }, delayMs: COLLECT_DELAY_MS },
    };
  }

  logger.info("Verification batch collected", {
    batchId: data.batchId,
    recorded: collected.recorded,
    failed: collected.failed,
    ...collected.verdicts,
  });
  return { kind: "collect", batchId: data.batchId, collected };
}
