import { Worker } from "bullmq";
import type IORedis from "ioredis";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { silentLogger } from "@/lib/logger";
import { loadPipelineConfig } from "@/lib/pipeline/config";
import type { PipelineResult } from "@/lib/pipeline/types";
import { handleSignalJob } from "@/lib/queue/signal-job-handler";
import {
  createRedisConnection,
  createSignalPipelineQueue,
  enqueueSignal,
  SIGNAL_PIPELINE_QUEUE,
  type SignalPipelineJob,
} from "@/lib/queue/signal-pipeline.queue";
import {
  createTestPool,
  FakeCopyGenerator,
  hasTestDb,
  insertContractorNear,
  insertSignal,
  resetSchema,
  truncateAll,
  TEST_OUTREACH_ENV,
} from "../helpers/db";

const TEST_REDIS_URL = process.env.TEST_REDIS_URL;

describe.skipIf(!hasTestDb || !TEST_REDIS_URL)("BullMQ signal-pipeline queue — Redis round-trip", () => {
  let pool: Pool;
  let connection: IORedis;
  let queue: ReturnType<typeof createSignalPipelineQueue>;
  let worker: Worker<SignalPipelineJob, PipelineResult>;
  const generator = new FakeCopyGenerator();

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
    await truncateAll(pool);
    connection = createRedisConnection(TEST_REDIS_URL!);
    queue = createSignalPipelineQueue(connection);
    await queue.obliterate({ force: true });
    worker = new Worker<SignalPipelineJob, PipelineResult>(
      SIGNAL_PIPELINE_QUEUE,
      (job) => handleSignalJob(job.data, { pool, copyGenerator: generator, config: loadPipelineConfig(TEST_OUTREACH_ENV), logger: silentLogger }),
      { connection, concurrency: 2 },
    );
    await worker.waitUntilReady();
  });

  afterAll(async () => {
    await worker?.close();
    await queue?.obliterate({ force: true });
    await queue?.close();
    await connection?.quit();
    await pool?.end();
  });

  it("processes an enqueued signal end to end and persists the matches", async () => {
    const signalId = await insertSignal(pool);
    await insertContractorNear(pool, signalId, { name: "Queue Co", milesFromSignal: 15 });

    const done = new Promise<PipelineResult>((resolve, reject) => {
      worker.on("completed", (job, result) => job.data.signalId === signalId && resolve(result));
      worker.on("failed", (job, error) => job?.data.signalId === signalId && reject(error));
    });
    await enqueueSignal(queue, signalId);

    await expect(done).resolves.toMatchObject({ status: "success", matched: 1, queued: 1 });
    const { rows } = await pool.query("SELECT match_status FROM matched_opportunities WHERE signal_id = $1", [signalId]);
    expect(rows).toEqual([{ match_status: "outreach_queued" }]);
  });

  it("fails a job for an unknown signal immediately, without burning retries", async () => {
    const missing = "00000000-0000-4000-8000-00000000dead";
    const failed = new Promise<{ attemptsMade: number; message: string }>((resolve) => {
      worker.on("failed", (job, error) => {
        if (job?.data.signalId === missing) resolve({ attemptsMade: job.attemptsMade, message: error.message });
      });
    });
    await enqueueSignal(queue, missing);

    const outcome = await failed;
    expect(outcome.attemptsMade).toBe(1); // UnrecoverableError: 5 configured attempts, only 1 used
    expect(outcome.message).toMatch(/not found/i);
  });

  it("dedupes: enqueueing the same signal twice yields one job", async () => {
    const paused = createSignalPipelineQueue(connection);
    const signalId = "00000000-0000-4000-8000-00000000beef";
    const first = await enqueueSignal(paused, signalId);
    const second = await enqueueSignal(paused, signalId);
    expect(second.jobId).toBe(first.jobId);
    await paused.close();
  });
});
