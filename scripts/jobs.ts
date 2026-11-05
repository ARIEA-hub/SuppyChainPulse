/**
 * The scheduled jobs, from the command line.
 *
 *   npm run jobs -- --status                      # what is scheduled, and when each job last ran
 *   npm run jobs -- --run=regulatory-daily        # run it once, now, exactly as the scheduler would
 *   npm run jobs -- --run=send-dry-run            # the report, now; sends nothing
 *
 * `--run` calls the same functions the worker does, so what it prints is what a scheduled run would
 * have done — including writing to the database. Exit code 1 if any step failed.
 *
 * `--status` reads two places that can independently be unreachable, and says which. Redis being
 * down tells you nothing about the heartbeats and the reverse, so each is reported on its own and a
 * failure to look is never printed as an empty list.
 */
import IORedis from "ioredis";
import { Queue } from "bullmq";
import { closePool, getPool } from "@/lib/db/pool";
import { loadConnectionEnv } from "@/lib/env";
import { describeError, readHeartbeats, SEND_DRY_RUN_JOB } from "@/lib/jobs/heartbeat";
import { REGULATORY_DAILY_JOB, runRegulatoryDaily } from "@/lib/jobs/regulatory-daily";
import { buildSchedules, loadScheduleConfig, SCHEDULER_QUEUE } from "@/lib/jobs/schedule";
import { runSendDryRun } from "@/lib/jobs/send-dry-run";
import type { StepOutcome } from "@/lib/jobs/run-step";

function flag(name: string): string | undefined {
  return process.argv.find((arg) => arg.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
}
const has = (name: string): boolean => process.argv.includes(`--${name}`);

function printSteps(steps: readonly StepOutcome[]): void {
  console.log("");
  for (const step of steps) {
    const detail = step.detail === null ? "" : `  ${Object.entries(step.detail).map(([k, v]) => `${k}=${v}`).join(" ")}`;
    console.log(`${step.ok ? "ok    " : "FAILED"}  ${step.job}${detail}`);
    if (step.error !== null) console.log(`        ${step.error}`);
  }
  console.log("");
}

async function status(): Promise<void> {
  const env = loadConnectionEnv();

  console.log("\nSchedules (from Redis):");
  // Fail fast rather than retry forever: a status command that hangs on a stopped Redis is useless.
  const connection = new IORedis(env.REDIS_URL, { maxRetriesPerRequest: 1, connectTimeout: 3000, retryStrategy: () => null });
  connection.on("error", () => undefined);
  try {
    const queue = new Queue(SCHEDULER_QUEUE, { connection });
    const registered = await queue.getJobSchedulers(0, -1, true);
    const expected = buildSchedules(loadScheduleConfig());
    for (const scheduler of registered) {
      const next = scheduler.next === undefined ? "unknown" : new Date(scheduler.next).toISOString();
      console.log(`  ${scheduler.key.padEnd(22)} ${scheduler.name.padEnd(18)} ${scheduler.pattern ?? ""} ${scheduler.tz ?? ""}  next ${next}`);
    }
    if (registered.length === 0) console.log("  (none registered — the scheduler worker has not started against this Redis)");
    const missing = expected.filter((spec) => !registered.some((r) => r.key === spec.id));
    for (const spec of missing) console.log(`  MISSING  ${spec.id} is expected but not registered`);
    await queue.close();
  } catch (error) {
    console.log(`  COULD NOT CHECK: ${describeError(error)}`);
    console.log("  (This says nothing about whether schedules exist.)");
  } finally {
    connection.disconnect();
  }

  console.log("\nHeartbeats (from the database):");
  try {
    const beats = await readHeartbeats(getPool());
    for (const beat of beats) {
      console.log(
        `  ${beat.jobName.padEnd(30)} last success ${beat.lastSuccessAt ?? "never"}` +
          `${beat.consecutiveFailures > 0 ? `  FAILING x${beat.consecutiveFailures}` : ""}`,
      );
      if (beat.consecutiveFailures > 0 && beat.lastError !== null) console.log(`      ${beat.lastError}`);
    }
    if (beats.length === 0) console.log("  (no job has ever recorded a heartbeat)");
  } catch (error) {
    console.log(`  COULD NOT CHECK: ${describeError(error)}`);
  }
  console.log("");
}

async function main(): Promise<void> {
  if (has("status")) return status();

  const job = flag("run");
  if (job === REGULATORY_DAILY_JOB) {
    const result = await runRegulatoryDaily({ pool: getPool() });
    printSteps(result.steps);
    process.exitCode = result.failed.length > 0 ? 1 : 0;
    return;
  }
  if (job === SEND_DRY_RUN_JOB) {
    const outcome = await runSendDryRun({ pool: getPool() });
    printSteps([outcome]);
    process.exitCode = outcome.ok ? 0 : 1;
    return;
  }
  if (job !== undefined) throw new Error(`Unknown job "${job}". Known: ${REGULATORY_DAILY_JOB}, ${SEND_DRY_RUN_JOB}.`);

  console.log("Usage: npm run jobs -- --status | --run=regulatory-daily | --run=send-dry-run");
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(closePool);
