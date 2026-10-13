/**
 * Background worker: verifies secondary-niche matches (the band between VECTOR_MATCH_THRESHOLD and
 * MATCH_HIGH_THRESHOLD) through the Anthropic Message Batches API.
 *
 *   npm run worker:secondary-verification
 *
 * Required env: DATABASE_URL, ANTHROPIC_API_KEY (or an `ant auth login` profile).
 * Optional: REDIS_URL, VERIFICATION_MODEL (default claude-haiku-5-5), VERIFICATION_BATCH_LIMIT.
 *
 * The worker enqueues the follow-up `collect` job that the handler asks for, so a submitted batch is
 * always picked up again — including across a restart, since BullMQ keeps delayed jobs in Redis.
 */
import { Worker } from "bullmq";
import { createPool } from "@/lib/db/pool";
import { loadConnectionEnv } from "@/lib/env";
import { consoleLogger } from "@/lib/logger";
import { createAnthropicVerificationClient } from "@/lib/pipeline/verification-client";
import {
  createSecondaryVerificationQueue,
  handleVerificationJob,
  SECONDARY_VERIFICATION_QUEUE,
  type VerificationJob,
  type VerificationJobResult,
} from "@/lib/queue/secondary-verification";
import { createRedisConnection } from "@/lib/queue/signal-pipeline.queue";

function batchLimit(): number {
  const raw = Number(process.env.VERIFICATION_BATCH_LIMIT ?? 200);
  if (!Number.isInteger(raw) || raw < 1 || raw > 10_000) {
    throw new Error("VERIFICATION_BATCH_LIMIT must be an integer between 1 and 10000");
  }
  return raw;
}

async function main(): Promise<void> {
  const logger = consoleLogger;
  const env = loadConnectionEnv();
  const limit = batchLimit();
  // Fail at startup rather than on the first job if credentials are missing.
  const client = createAnthropicVerificationClient();

  const pool = createPool({ connectionString: env.DATABASE_URL, max: env.DB_POOL_MAX });
  const redis = createRedisConnection(env.REDIS_URL);
  const queue = createSecondaryVerificationQueue(redis);

  const worker = new Worker<VerificationJob, VerificationJobResult>(
    SECONDARY_VERIFICATION_QUEUE,
    async (job) => {
      const result = await handleVerificationJob(job.data, { pool, client, logger, limit });
      if (result.next) {
        await queue.add(result.next.job.kind, result.next.job, {
          delay: result.next.delayMs,
          jobId: `verify-collect-${result.next.job.kind === "collect" ? result.next.job.batchId : "unknown"}`,
        });
      }
      return result;
    },
    // One batch at a time: the work is a single API round trip plus writes, not a parallel workload.
    { connection: redis, concurrency: 1 },
  );

  worker.on("failed", (job, error) =>
    logger.error("Verification job failed", { jobId: job?.id, attemptsMade: job?.attemptsMade, error }),
  );
  worker.on("error", (error) => logger.error("Worker error", { error }));

  logger.info("secondary-verification worker started", {
    queue: SECONDARY_VERIFICATION_QUEUE,
    model: client.model,
    limit,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${signal}; draining in-flight jobs`);
    try {
      await worker.close();
      await queue.close();
      await redis.quit();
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
