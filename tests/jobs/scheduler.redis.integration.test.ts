/**
 * The schedule against a real Redis: registering twice leaves one of each, a "restart" leaves one
 * of each, a retired schedule is removed, and a job added to the queue runs the real job code.
 *
 * Gated on TEST_REDIS_URL like the other queue tests. Each run uses its own queue name, so it
 * cannot collide with another test or with the containerised stack, which lives in database 1.
 */
import { Queue, QueueEvents, Worker } from "bullmq";
import type IORedis from "ioredis";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runScheduledJob } from "@/lib/jobs/dispatch";
import { readHeartbeats } from "@/lib/jobs/heartbeat";
import { REGULATORY_DAILY_JOB, type SourceAdapter } from "@/lib/jobs/regulatory-daily";
import {
  buildSchedules,
  loadScheduleConfig,
  registerSchedules,
  SCHEDULED_JOB_OPTIONS,
  type ScheduleSpec,
} from "@/lib/jobs/schedule";
import { createSyntheticEmbeddingProvider } from "@/lib/embeddings/synthetic";
import { silentLogger } from "@/lib/logger";
import { createRedisConnection } from "@/lib/queue/signal-pipeline.queue";
import { createTestPool, hasTestDb, resetSchema } from "../helpers/db";

const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
const QUEUE_NAME = `scheduler-test-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

describe.skipIf(!hasTestDb || !TEST_REDIS_URL)("scheduled jobs on a real queue", () => {
  let pool: Pool;
  let connection: IORedis;
  let queue: Queue;
  const specs = buildSchedules(loadScheduleConfig({}));

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
    connection = createRedisConnection(TEST_REDIS_URL!);
    queue = new Queue(QUEUE_NAME, { connection, defaultJobOptions: SCHEDULED_JOB_OPTIONS });
    await queue.obliterate({ force: true });
  });
  afterAll(async () => {
    await queue.obliterate({ force: true });
    await queue.close();
    await connection.quit();
    await pool.end();
  });

  const keys = async (target: Queue = queue): Promise<string[]> =>
    (await target.getJobSchedulers(0, -1, true)).map((scheduler) => scheduler.key).sort();

  describe("registration", () => {
    it("creates one scheduler per schedule, with the pattern and zone asked for", async () => {
      const result = await registerSchedules(queue, specs);

      expect(result).toEqual({ registered: ["daily:regulatory", "daily:send-dry-run"], removed: [] });
      expect(await keys()).toEqual(["daily:regulatory", "daily:send-dry-run"]);
      const regulatory = await queue.getJobScheduler("daily:regulatory");
      expect(regulatory).toMatchObject({ name: REGULATORY_DAILY_JOB, pattern: "0 11 * * *", tz: "UTC" });
    });

    it("does not duplicate when registered again", async () => {
      await registerSchedules(queue, specs);
      await registerSchedules(queue, specs);
      await registerSchedules(queue, specs);

      expect(await keys()).toEqual(["daily:regulatory", "daily:send-dry-run"]);
      expect(await queue.getJobSchedulersCount()).toBe(2);
      // One pending run per scheduler, not one per registration.
      expect(await queue.getDelayedCount()).toBe(2);
    });

    it("survives a restart: a fresh process registering again leaves the same two", async () => {
      // A new Queue object on a new connection is what a restarted worker is.
      const reconnected = createRedisConnection(TEST_REDIS_URL!);
      const restarted = new Queue(QUEUE_NAME, { connection: reconnected, defaultJobOptions: SCHEDULED_JOB_OPTIONS });
      try {
        await registerSchedules(restarted, specs);
        expect(await keys(restarted)).toEqual(["daily:regulatory", "daily:send-dry-run"]);
        expect(await restarted.getDelayedCount()).toBe(2);
      } finally {
        await restarted.close();
        await reconnected.quit();
      }
    });

    it("updates a schedule in place when its pattern changes", async () => {
      await registerSchedules(queue, buildSchedules({ ...loadScheduleConfig({}), regulatoryCron: "5 6 * * *" }));

      expect(await queue.getJobSchedulersCount()).toBe(2);
      expect(await queue.getJobScheduler("daily:regulatory")).toMatchObject({ pattern: "5 6 * * *" });
      // Put it back for the tests that follow.
      await registerSchedules(queue, specs);
    });

    it("removes a scheduler that is no longer in the registry", async () => {
      await queue.upsertJobScheduler("retired:old-job", { pattern: "0 3 * * *" }, { name: "old-job", data: {} });
      expect(await queue.getJobSchedulersCount()).toBe(3);

      const result = await registerSchedules(queue, specs);

      // Without this a renamed or retired schedule would keep firing a job nobody expects.
      expect(result.removed).toEqual(["retired:old-job"]);
      expect(await keys()).toEqual(["daily:regulatory", "daily:send-dry-run"]);
    });

    it("rejects an invalid pattern rather than registering something that never fires", async () => {
      const bad: ScheduleSpec[] = [{ ...specs[0], pattern: "99 99 * * *" }];
      await expect(registerSchedules(queue, bad)).rejects.toThrow();
    });
  });

  describe("a job on the queue", () => {
    const fakeRegisters: Record<string, SourceAdapter> = {
      US_FEDERAL_REGISTER: { fetch: async () => [] },
      EU_EURLEX: { fetch: async () => [] },
    };

    async function runThroughWorker(adapters: Record<string, SourceAdapter>) {
      const events = new QueueEvents(QUEUE_NAME, { connection: createRedisConnection(TEST_REDIS_URL!) });
      const worker = new Worker(
        QUEUE_NAME,
        (job) =>
          runScheduledJob(job.name, {
            pool,
            logger: silentLogger,
            regulatory: {
              adapters,
              createEmbeddings: () => ({ provider: createSyntheticEmbeddingProvider(), canonicalWeight: 0.6 }),
            },
          }),
        { connection: createRedisConnection(TEST_REDIS_URL!), concurrency: 1 },
      );
      try {
        await Promise.all([worker.waitUntilReady(), events.waitUntilReady()]);
        // attempts: 1 so a failing job fails once, here, instead of waiting out a ten-minute backoff.
        const job = await queue.add(REGULATORY_DAILY_JOB, {}, { attempts: 1, removeOnComplete: true, removeOnFail: true });
        return await job.waitUntilFinished(events, 30_000).then(
          (value) => ({ ok: true as const, value }),
          (error: Error) => ({ ok: false as const, error }),
        );
      } finally {
        await worker.close();
        await events.close();
      }
    }

    it("runs the real job and leaves a heartbeat for each step", async () => {
      await pool.query("TRUNCATE job_heartbeats");
      await pool.query("UPDATE regulatory_sources SET enabled = (api_base IS NOT NULL), auto_promote = (code = 'US_FEDERAL_REGISTER')");

      const result = await runThroughWorker(fakeRegisters);

      expect(result.ok).toBe(true);
      const jobs = (await readHeartbeats(pool)).map((beat) => beat.jobName);
      expect(jobs).toEqual(expect.arrayContaining(["poll:EU_EURLEX", "poll:US_FEDERAL_REGISTER", "auto-promote"]));
    });

    it("fails the queue's job when a step failed, with the cause in the failure", async () => {
      await pool.query("TRUNCATE job_heartbeats");
      const down: SourceAdapter = {
        fetch: async () => {
          throw new Error("Federal Register returned 503");
        },
      };

      const result = await runThroughWorker({ ...fakeRegisters, US_FEDERAL_REGISTER: down });

      expect(result.ok).toBe(false);
      expect(result.ok === false && result.error.message).toMatch(/poll:US_FEDERAL_REGISTER.*503/);
      expect((await readHeartbeats(pool)).find((b) => b.jobName === "poll:US_FEDERAL_REGISTER")?.consecutiveFailures).toBe(1);
    });

    it("refuses a job name it does not know, without retrying", async () => {
      const events = new QueueEvents(QUEUE_NAME, { connection: createRedisConnection(TEST_REDIS_URL!) });
      const worker = new Worker(QUEUE_NAME, (job) => runScheduledJob(job.name, { pool, logger: silentLogger }), {
        connection: createRedisConnection(TEST_REDIS_URL!),
      });
      try {
        await Promise.all([worker.waitUntilReady(), events.waitUntilReady()]);
        const job = await queue.add("send-real-mail", {}, { attempts: 5 });
        await expect(job.waitUntilFinished(events, 30_000)).rejects.toThrow(/Unknown scheduled job "send-real-mail"/);
        // Unrecoverable: five attempts were allowed and exactly one was made, because retrying a
        // registry mismatch cannot fix it.
        const failed = await queue.getJob(String(job.id));
        expect(failed?.attemptsMade).toBe(1);
        await failed?.remove();
      } finally {
        await worker.close();
        await events.close();
      }
    });
  });
});
