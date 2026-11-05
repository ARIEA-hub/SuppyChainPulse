/**
 * From a job name on the queue to the work it stands for.
 *
 * Separate from the worker process so the routing is testable without starting one: the worker is
 * the part that cannot be unit-tested (it owns signals, connections and `process.exit`), so it is
 * kept to wiring and this carries the decisions.
 */
import { UnrecoverableError } from "bullmq";
import type { Pool } from "pg";
import { SEND_DRY_RUN_JOB } from "@/lib/jobs/heartbeat";
import { REGULATORY_DAILY_JOB, runRegulatoryDaily, type RegulatoryDailyDeps } from "@/lib/jobs/regulatory-daily";
import { assertNoFailedSteps } from "@/lib/jobs/run-step";
import { runSendDryRun, type SendDryRunDeps } from "@/lib/jobs/send-dry-run";
import type { Logger } from "@/lib/logger";

export interface DispatchDeps {
  pool: Pool;
  logger?: Logger;
  /** Overrides for tests: fake registers, a fake embedding provider. */
  regulatory?: Partial<Omit<RegulatoryDailyDeps, "pool" | "logger">>;
  sendReport?: Partial<Omit<SendDryRunDeps, "pool" | "logger">>;
}

/**
 * Runs the named job and throws if any of its steps failed.
 *
 * Throwing is what makes a failed step a failed *job*: the queue records it, and its retry engages.
 * The failures themselves are already in `job_heartbeats` and the log by the time this throws.
 */
export async function runScheduledJob(name: string, deps: DispatchDeps): Promise<Record<string, unknown>> {
  switch (name) {
    case REGULATORY_DAILY_JOB: {
      const result = await runRegulatoryDaily({ pool: deps.pool, logger: deps.logger, ...deps.regulatory });
      assertNoFailedSteps(result.steps);
      return { steps: result.steps.length };
    }
    case SEND_DRY_RUN_JOB: {
      const outcome = await runSendDryRun({ pool: deps.pool, logger: deps.logger, ...deps.sendReport });
      assertNoFailedSteps([outcome]);
      return outcome.detail ?? {};
    }
    default:
      // A job this build does not know is a registry/worker mismatch, and retrying cannot fix it.
      throw new UnrecoverableError(`Unknown scheduled job "${name}"`);
  }
}
