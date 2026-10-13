import { Queue, type JobsOptions } from "bullmq";
import IORedis from "ioredis";
import type { PipelineResult } from "@/lib/pipeline/types";

export const SIGNAL_PIPELINE_QUEUE = "signal-pipeline";

export interface SignalPipelineJob {
  signalId: string;
}

/**
 * Transient failures (LLM 429/5xx, DB blips, embedding not written yet) retry with exponential backoff;
 * permanent ones are converted to UnrecoverableError in the job handler and skip retries entirely.
 */
export const SIGNAL_JOB_OPTIONS: JobsOptions = {
  attempts: 5,
  backoff: { type: "exponential", delay: 5_000 },
  removeOnComplete: { age: 60 * 60, count: 1_000 },
  removeOnFail: { age: 7 * 24 * 60 * 60 },
};

/** BullMQ blocking commands require `maxRetriesPerRequest: null` on the shared ioredis connection. */
export function createRedisConnection(url: string): IORedis {
  return new IORedis(url, { maxRetriesPerRequest: null });
}

export function createSignalPipelineQueue(connection: IORedis): Queue<SignalPipelineJob, PipelineResult> {
  return new Queue<SignalPipelineJob, PipelineResult>(SIGNAL_PIPELINE_QUEUE, {
    connection,
    defaultJobOptions: SIGNAL_JOB_OPTIONS,
  });
}

/**
 * Enqueue one signal for processing. The job id is derived from the signal id, so enqueueing the same signal
 * twice while a job for it is still retained is a no-op rather than a duplicate run.
 */
export async function enqueueSignal(
  queue: Queue<SignalPipelineJob, PipelineResult>,
  signalId: string,
): Promise<{ jobId: string }> {
  const job = await queue.add("process-signal", { signalId }, { jobId: `signal-${signalId}` });
  return { jobId: String(job.id) };
}
