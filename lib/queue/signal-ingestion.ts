import { Queue, UnrecoverableError } from "bullmq";
import type IORedis from "ioredis";
import { ZodError } from "zod";
import { EmbeddingError } from "@/lib/embeddings/provider";
import {
  ingestSignal,
  SignalNormalizationError,
  type IngestionDeps,
  type IngestionResult,
  type SignalIngestionInput,
} from "@/lib/ingestion/signals";
import { SIGNAL_JOB_OPTIONS } from "@/lib/queue/signal-pipeline.queue";

export const SIGNAL_INGESTION_QUEUE = "signal-ingestion";

export function createSignalIngestionQueue(connection: IORedis): Queue<SignalIngestionInput, IngestionResult> {
  return new Queue<SignalIngestionInput, IngestionResult>(SIGNAL_INGESTION_QUEUE, {
    connection,
    defaultJobOptions: SIGNAL_JOB_OPTIONS,
  });
}

/** Enqueue raw signal text. A feed-supplied external id dedupes repeat deliveries of the same notice. */
export async function enqueueRawSignal(
  queue: Queue<SignalIngestionInput, IngestionResult>,
  input: SignalIngestionInput,
): Promise<{ jobId: string }> {
  const job = await queue.add(
    "ingest-signal",
    input,
    input.externalId ? { jobId: `ingest-${input.externalId}` } : undefined,
  );
  return { jobId: String(job.id) };
}

export interface IngestionJobDeps extends IngestionDeps {
  /** Hands the stored signal to the matching pipeline. */
  onIngested: (signalId: string) => Promise<void>;
}

/**
 * Error classification for an ingestion job:
 *   - malformed payload, untranslatable trade text, or a non-retryable provider error
 *       -> UnrecoverableError: a human must fix the data or the configuration;
 *   - rate limits, provider 5xx, network, database blips -> rethrown for BullMQ backoff.
 */
export async function handleIngestionJob(data: unknown, deps: IngestionJobDeps): Promise<IngestionResult> {
  let result: IngestionResult;
  try {
    result = await ingestSignal(data as SignalIngestionInput, deps);
  } catch (error) {
    if (error instanceof ZodError || error instanceof SignalNormalizationError) {
      throw new UnrecoverableError(error.message);
    }
    if (error instanceof EmbeddingError && !error.retryable) {
      throw new UnrecoverableError(error.message);
    }
    throw error;
  }
  await deps.onIngested(result.signalId);
  return result;
}
