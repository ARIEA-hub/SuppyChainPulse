/**
 * Enqueue a signal for the background worker.
 *
 *   npm run pipeline:enqueue -- <signal-uuid>
 */
import { z } from "zod";
import { loadConnectionEnv } from "@/lib/env";
import { consoleLogger } from "@/lib/logger";
import { createRedisConnection, createSignalPipelineQueue, enqueueSignal } from "@/lib/queue/signal-pipeline.queue";

async function main(): Promise<void> {
  const signalId = z.uuid().parse(process.argv[2]);
  const connection = createRedisConnection(loadConnectionEnv().REDIS_URL);
  const queue = createSignalPipelineQueue(connection);
  try {
    const { jobId } = await enqueueSignal(queue, signalId);
    consoleLogger.info("Signal enqueued", { signalId, jobId });
  } finally {
    await queue.close();
    await connection.quit();
  }
}

main().catch((error) => {
  consoleLogger.error("Enqueue failed", { error });
  process.exitCode = 1;
});
