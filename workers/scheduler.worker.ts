/**
 * Background worker: runs the scheduled jobs (daily regulatory poll and promotion, and the daily
 * send dry-run report).
 *
 *   npm run worker:scheduler
 *
 * Required env: DATABASE_URL. Optional: REDIS_URL, SCHEDULER_REGULATORY_CRON, SCHEDULER_SEND_REPORT_CRON,
 * SCHEDULER_TIMEZONE. For promotion to work it also needs OPENAI_API_KEY — and it does **not** refuse
 * to start without one. A worker that exits when the key is missing would stop the polls too and leave
 * only a restart loop for evidence; instead it starts, polls, and fails the promotion step loudly each
 * day, which the health check then reports.
 *
 * Registers its schedules on every start. That is safe by construction: schedulers are upserted by id,
 * so a restart updates them in place and never adds a second.
 *
 * Kept to wiring. What each job does is in `lib/jobs/`, where it can be tested without a process.
 */
import { Queue, Worker, type Job } from "bullmq";
import { createPool } from "@/lib/db/pool";
import { loadConnectionEnv } from "@/lib/env";
import { runScheduledJob } from "@/lib/jobs/dispatch";
import {
  buildSchedules,
  loadScheduleConfig,
  registerSchedules,
  SCHEDULED_JOB_OPTIONS,
  SCHEDULER_QUEUE,
} from "@/lib/jobs/schedule";
import { consoleLogger } from "@/lib/logger";
import { createRedisConnection } from "@/lib/queue/signal-pipeline.queue";

async function main(): Promise<void> {
  const logger = consoleLogger;
  const env = loadConnectionEnv();
  // An invalid cron or time zone should stop the worker at startup, where a person is looking.
  const scheduleConfig = loadScheduleConfig();

  const pool = createPool({ connectionString: env.DATABASE_URL, max: 4 });
  const connection = createRedisConnection(env.REDIS_URL);
  const queue = new Queue(SCHEDULER_QUEUE, { connection, defaultJobOptions: SCHEDULED_JOB_OPTIONS });

  const registration = await registerSchedules(queue, buildSchedules(scheduleConfig));
  logger.info("Schedules registered", { ...registration, ...scheduleConfig });

  const worker = new Worker(SCHEDULER_QUEUE, (job: Job) => runScheduledJob(job.name, { pool, logger }), {
    connection,
    // One at a time: steps within a job are sequential on purpose, and two overlapping runs of the
    // same poll would only contend for the same rows.
    concurrency: 1,
  });

  worker.on("completed", (job) => logger.info("Scheduled job completed", { jobId: job.id, name: job.name }));
  worker.on("failed", (job, error) =>
    logger.error("Scheduled job failed", {
      jobId: job?.id,
      name: job?.name,
      attemptsMade: job?.attemptsMade,
      error,
    }),
  );
  worker.on("error", (error) => logger.error("Scheduler worker error", { error }));

  logger.info("scheduler worker started", { queue: SCHEDULER_QUEUE });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${signal}; letting the running job finish`);
    try {
      await worker.close();
      await queue.close();
      await connection.quit();
      await pool.end();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error: unknown) => {
  consoleLogger.error("scheduler worker failed to start", { error });
  process.exit(1);
});
