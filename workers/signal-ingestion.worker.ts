/**
 * Background worker: consumes raw signal text from the `signal-ingestion` queue, normalises trade
 * vocabulary, embeds, persists, and enqueues the stored signal for matching (spec §4 Phase 1).
 *
 *   npm run worker:signal-ingestion
 *
 * Required env: DATABASE_URL, OPENAI_API_KEY. Optional: REDIS_URL, WORKER_CONCURRENCY,
 * EMBEDDING_MODEL, EMBEDDING_CANONICAL_WEIGHT.
 */
import { Worker } from "bullmq";
import { createPool } from "@/lib/db/pool";
import { createDefaultEmbeddingProvider, loadEmbeddingConfig } from "@/lib/embeddings/provider";
import { loadConnectionEnv } from "@/lib/env";
import type { IngestionResult, SignalIngestionInput } from "@/lib/ingestion/signals";
import { consoleLogger } from "@/lib/logger";
import { handleIngestionJob, SIGNAL_INGESTION_QUEUE } from "@/lib/queue/signal-ingestion";
import {
  createRedisConnection,
  createSignalPipelineQueue,
  enqueueSignal,
} from "@/lib/queue/signal-pipeline.queue";

async function main(): Promise<void> {
  const logger = consoleLogger;
  const env = loadConnectionEnv();
  const embeddingConfig = loadEmbeddingConfig();
  // Fail at startup, not on the first job, if the provider cannot be constructed.
  const embeddings = createDefaultEmbeddingProvider(embeddingConfig);

  const pool = createPool({ connectionString: env.DATABASE_URL, max: Math.max(env.DB_POOL_MAX, env.WORKER_CONCURRENCY) });
  const connection = createRedisConnection(env.REDIS_URL);
  const matchingQueue = createSignalPipelineQueue(connection);

  const worker = new Worker<SignalIngestionInput, IngestionResult>(
    SIGNAL_INGESTION_QUEUE,
    (job) =>
      handleIngestionJob(job.data, {
        pool,
        embeddings,
        canonicalWeight: embeddingConfig.canonicalWeight,
        logger,
        onIngested: async (signalId) => {
          await enqueueSignal(matchingQueue, signalId);
        },
      }),
    { connection, concurrency: env.WORKER_CONCURRENCY },
  );

  worker.on("completed", (job, result) =>
    logger.info("Signal ingested", {
      jobId: job.id,
      signalId: result.signalId,
      categories: result.categories,
      ambiguous: result.ambiguous.length,
    }),
  );
  worker.on("failed", (job, error) =>
    logger.error("Ingestion job failed", { jobId: job?.id, attemptsMade: job?.attemptsMade, error }),
  );
  worker.on("error", (error) => logger.error("Worker error", { error }));

  logger.info("signal-ingestion worker started", {
    queue: SIGNAL_INGESTION_QUEUE,
    embeddingModel: embeddings.model,
    canonicalWeight: embeddingConfig.canonicalWeight,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${signal}; draining in-flight jobs`);
    try {
      await worker.close();
      await matchingQueue.close();
      await connection.quit();
      await pool.end();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error) => {
  consoleLogger.error("Worker failed to start", { error });
  process.exit(1);
});
