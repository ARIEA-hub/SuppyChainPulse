/**
 * Background worker: consumes the `signal-pipeline` queue and runs the Privacy Filter + PostGIS Spatial Matcher
 * for each signal (spec §4 Phases 2-3, §9 "Worker Engine (BullMQ + Redis Async)").
 *
 *   npm run worker:signal-pipeline
 *
 * Required env: DATABASE_URL. Optional: REDIS_URL, WORKER_CONCURRENCY, DB_POOL_MAX, OUTREACH_MODEL, MATCH_*,
 * COPY_CONCURRENCY, and Anthropic credentials (ANTHROPIC_API_KEY or an `ant auth login` profile).
 */
import { Worker } from "bullmq";
import { createPool } from "@/lib/db/pool";
import { loadConnectionEnv } from "@/lib/env";
import { consoleLogger } from "@/lib/logger";
import { createAnthropicCopyGenerator } from "@/lib/pipeline/copy";
import { loadPipelineConfig } from "@/lib/pipeline/config";
import type { PipelineResult } from "@/lib/pipeline/types";
import { handleSignalJob } from "@/lib/queue/signal-job-handler";
import {
  createRedisConnection,
  SIGNAL_PIPELINE_QUEUE,
  type SignalPipelineJob,
} from "@/lib/queue/signal-pipeline.queue";

async function main(): Promise<void> {
  const logger = consoleLogger;
  const env = loadConnectionEnv();
  const config = loadPipelineConfig();

  const pool = createPool({ connectionString: env.DATABASE_URL, max: Math.max(env.DB_POOL_MAX, env.WORKER_CONCURRENCY) });
  const connection = createRedisConnection(env.REDIS_URL);
  const copyGenerator = createAnthropicCopyGenerator();

  const worker = new Worker<SignalPipelineJob, PipelineResult>(
    SIGNAL_PIPELINE_QUEUE,
    (job) => handleSignalJob(job.data, { pool, copyGenerator, config, logger }),
    { connection, concurrency: env.WORKER_CONCURRENCY },
  );

  worker.on("completed", (job, result) =>
    logger.info("Job completed", { jobId: job.id, signalId: job.data.signalId, status: result.status }),
  );
  worker.on("failed", (job, error) =>
    logger.error("Job failed", {
      jobId: job?.id,
      signalId: job?.data.signalId,
      attemptsMade: job?.attemptsMade,
      error,
    }),
  );
  worker.on("error", (error) => logger.error("Worker error", { error }));

  logger.info("signal-pipeline worker started", {
    queue: SIGNAL_PIPELINE_QUEUE,
    concurrency: env.WORKER_CONCURRENCY,
    radiusMiles: config.radiusMiles,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${signal}; draining in-flight jobs`);
    try {
      await worker.close(); // waits for active jobs to finish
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
