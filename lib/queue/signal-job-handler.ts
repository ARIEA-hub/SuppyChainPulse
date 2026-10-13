import { UnrecoverableError } from "bullmq";
import { ZodError } from "zod";
import { executeSignalPipeline, type PipelineDeps } from "@/lib/pipeline/matcher";
import { SignalNotFoundError, type PipelineResult } from "@/lib/pipeline/types";

/**
 * Some high-priority matches were saved but their outreach copy could not be generated. The rows are safe in
 * the database as 'detected'; failing the job makes BullMQ re-run the (idempotent) pipeline with backoff,
 * which retries only those rows. After the final attempt the job lands in the failed set for alerting.
 */
export class OutreachCopyIncompleteError extends Error {
  constructor(
    readonly signalId: string,
    readonly failed: number,
  ) {
    super(`Outreach copy generation failed for ${failed} match(es) on signal ${signalId}; matches are saved as 'detected'`);
    this.name = "OutreachCopyIncompleteError";
  }
}

/**
 * BullMQ job processor body. Its job is error classification:
 *   - malformed payload / signal id that does not exist  -> UnrecoverableError (retrying cannot help);
 *   - copy generation failed for some matches            -> OutreachCopyIncompleteError (retry just those);
 *   - everything else (DB or LLM outage, embedding not ready yet, ...) -> rethrown so BullMQ retries with backoff.
 */
export async function handleSignalJob(data: unknown, deps: Partial<PipelineDeps>): Promise<PipelineResult> {
  let result: PipelineResult;
  try {
    result = await executeSignalPipeline(data as { signalId: string }, deps);
  } catch (error) {
    if (error instanceof ZodError || error instanceof SignalNotFoundError) {
      throw new UnrecoverableError(error.message);
    }
    throw error;
  }

  if (result.status === "success" && result.copyFailures > 0) {
    throw new OutreachCopyIncompleteError(result.signalId, result.copyFailures);
  }
  return result;
}
