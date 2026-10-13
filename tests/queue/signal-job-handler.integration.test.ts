import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { silentLogger } from "@/lib/logger";
import { loadPipelineConfig } from "@/lib/pipeline/config";
import { handleSignalJob, OutreachCopyIncompleteError } from "@/lib/queue/signal-job-handler";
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

describe.skipIf(!hasTestDb)("handleSignalJob — copy-failure retry contract", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await truncateAll(pool);
  });

  const deps = (copyGenerator: FakeCopyGenerator) => ({
    pool,
    copyGenerator,
    config: loadPipelineConfig(TEST_OUTREACH_ENV),
    logger: silentLogger,
  });

  it("fails the job when a copy fails (so BullMQ retries), keeps the match, and the retry completes it", async () => {
    const signalId = await insertSignal(pool);
    await insertContractorNear(pool, signalId, { name: "Flaky Co", milesFromSignal: 10 });
    const failing = new FakeCopyGenerator();
    failing.failFor.add("Flaky Co");

    // Attempt 1: LLM failure -> job fails with a retryable (non-Unrecoverable) error; the match is not lost.
    const failure = await handleSignalJob({ signalId }, deps(failing)).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(OutreachCopyIncompleteError);
    expect((failure as OutreachCopyIncompleteError).failed).toBe(1);
    const parked = await pool.query("SELECT match_status, generated_copy FROM matched_opportunities WHERE signal_id = $1", [signalId]);
    expect(parked.rows).toEqual([{ match_status: "detected", generated_copy: null }]);

    // Attempt 2 (BullMQ retry): LLM healthy -> job succeeds and the same row is upgraded in place.
    const healthy = new FakeCopyGenerator();
    await expect(handleSignalJob({ signalId }, deps(healthy))).resolves.toMatchObject({ status: "success", queued: 1 });
    const done = await pool.query("SELECT match_status, generated_copy FROM matched_opportunities WHERE signal_id = $1", [signalId]);
    expect(done.rows).toHaveLength(1);
    expect(done.rows[0].match_status).toBe("outreach_queued");
    expect(done.rows[0].generated_copy).toContain("Flaky Co");
  });

  it("does not fail the job for parked secondary-niche matches (they await verification, not a retry)", async () => {
    const signalId = await insertSignal(pool);
    await insertContractorNear(pool, signalId, {
      name: "Niche Co",
      milesFromSignal: 10,
      embedding: `[0.8,${Math.sqrt(1 - 0.64)},${new Array(1534).fill(0).join(",")}]`,
    });
    await expect(handleSignalJob({ signalId }, deps(new FakeCopyGenerator()))).resolves.toMatchObject({
      status: "success",
      pendingVerification: 1,
      copyFailures: 0,
    });
  });
});
