/**
 * Job heartbeats (migration 0025).
 *
 * The distinction these pin down is between an attempt and a success. A job that fails every night
 * attempts every night; a staleness check that read attempts would call it healthy.
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  describeError,
  readHeartbeats,
  recordAttempt,
  recordFailure,
  recordSuccess,
  sourcePollJob,
} from "@/lib/jobs/heartbeat";
import { createTestPool, hasTestDb, resetSchema } from "../helpers/db";

describe.skipIf(!hasTestDb)("job heartbeats", () => {
  let pool: Pool;
  const JOB = "poll:US_FEDERAL_REGISTER";

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE job_heartbeats");
  });

  const only = async () => (await readHeartbeats(pool))[0];

  it("names a poll after its source, so one register cannot mask another", () => {
    expect(sourcePollJob("EU_EURLEX")).toBe("poll:EU_EURLEX");
  });

  it("records an attempt without claiming it worked", async () => {
    await recordAttempt(pool, JOB);

    expect(await only()).toMatchObject({
      jobName: JOB,
      lastSuccessAt: null,
      lastError: null,
      consecutiveFailures: 0,
    });
    expect((await only()).lastAttemptAt).not.toBeNull();
  });

  it("records a success, clears the streak and keeps what the run did", async () => {
    await recordFailure(pool, JOB, new Error("boom"));
    await recordSuccess(pool, JOB, { fetched: 31, inserted: 4 });

    const beat = await only();
    expect(beat.lastSuccessAt).not.toBeNull();
    expect(beat.consecutiveFailures).toBe(0);
    expect(beat.lastDetail).toEqual({ fetched: 31, inserted: 4 });
  });

  it("counts a streak of failures and keeps the latest message", async () => {
    await recordFailure(pool, JOB, new Error("first"));
    await recordFailure(pool, JOB, new Error("second"));
    await recordFailure(pool, JOB, new Error("third"));

    const beat = await only();
    expect(beat.consecutiveFailures).toBe(3);
    expect(beat.lastError).toContain("third");
    expect(beat.lastErrorAt).not.toBeNull();
  });

  it("never lets a failure erase the last success", async () => {
    await recordSuccess(pool, JOB);
    const before = (await only()).lastSuccessAt;

    await recordFailure(pool, JOB, new Error("boom"));

    expect((await only()).lastSuccessAt).toBe(before);
  });

  it("keeps the last error after recovery, with the streak back at zero to say it is over", async () => {
    await recordFailure(pool, JOB, new Error("503 from the register"));
    await recordSuccess(pool, JOB);

    const beat = await only();
    expect(beat.lastError).toContain("503");
    expect(beat.consecutiveFailures).toBe(0);
  });

  it("leaves a fresher attempt than success when a run dies after starting", async () => {
    // The signature of a job that crashes mid-run: it said it started, and never said it finished.
    await recordSuccess(pool, JOB);
    await pool.query("UPDATE job_heartbeats SET last_success_at = last_success_at - interval '1 day'");
    await recordAttempt(pool, JOB);

    const beat = await only();
    expect(new Date(beat.lastAttemptAt as string).getTime()).toBeGreaterThan(new Date(beat.lastSuccessAt as string).getTime());
  });

  it("tracks each job on its own row", async () => {
    await recordSuccess(pool, "poll:US_FEDERAL_REGISTER");
    await recordFailure(pool, "poll:EU_EURLEX", new Error("down"));

    const beats = await readHeartbeats(pool, "poll:");
    expect(beats.map((b) => [b.jobName, b.consecutiveFailures])).toEqual([
      ["poll:EU_EURLEX", 1],
      ["poll:US_FEDERAL_REGISTER", 0],
    ]);
  });

  it("refuses a job name that is not a plain identifier", async () => {
    await expect(recordAttempt(pool, "bad name; DROP TABLE")).rejects.toThrow(/job_name/);
    await expect(recordAttempt(pool, "")).rejects.toThrow();
  });

  it("will not store an error without saying when", async () => {
    await expect(
      pool.query("INSERT INTO job_heartbeats (job_name, last_error) VALUES ('x', 'oops')"),
    ).rejects.toMatchObject({ constraint: "heartbeat_error_is_dated" });
  });

  describe("describing an error", () => {
    it("names the kind of error and keeps its message", () => {
      expect(describeError(new TypeError("bad input"))).toBe("TypeError: bad input");
    });

    it("accepts a thrown value that is not an Error", () => {
      expect(describeError("plain string")).toBe("plain string");
    });

    it("cuts a very long message so one job cannot bloat a row", () => {
      const described = describeError(new Error("x".repeat(5000)));
      expect(described.length).toBeLessThan(2100);
      expect(described.endsWith("…")).toBe(true);
    });
  });
});
