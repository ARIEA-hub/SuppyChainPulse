/**
 * What runs when, and how a restart leaves it exactly as it was.
 *
 * Two scheduled jobs, and the shortness of the list is deliberate:
 *
 *   regulatory-daily   poll each register, then promote what qualifies
 *   send-dry-run       write what is waiting to the log — a report, never a send
 *
 * **Real sending is not scheduled and there is no setting that schedules it.** It remains a command
 * with a person's name on it. A test asserts the registry contains nothing else, so adding a send
 * to a timer is a visible change to a list, not a quiet edit to a worker.
 *
 * ── Surviving restarts without duplicating ─────────────────────────────────────────────────────
 *
 * Schedules are BullMQ *job schedulers*, upserted by id. Upserting an existing id updates it in
 * place rather than adding a second, so the worker can register on every start without the schedule
 * growing; a restart, a redeploy and a crash loop all leave one scheduler per id. If the worker is
 * down across a tick, the one overdue job runs when it returns — there is no backlog of missed days
 * to replay, which for "poll for anything new since last time" is exactly right.
 *
 * Registration also *removes* any scheduler whose id is no longer in the registry. Without that, a
 * renamed or retired schedule would stay in Redis firing a job nobody expects, for as long as Redis
 * keeps its data.
 */
import type { JobsOptions, Queue } from "bullmq";
import { z } from "zod";
import { formatIssues } from "@/lib/env";
import { SEND_DRY_RUN_JOB } from "@/lib/jobs/heartbeat";
import { REGULATORY_DAILY_JOB } from "@/lib/jobs/regulatory-daily";

export const SCHEDULER_QUEUE = "scheduler";

export type ScheduledJobName = typeof REGULATORY_DAILY_JOB | typeof SEND_DRY_RUN_JOB;

export interface ScheduleSpec {
  /** The scheduler's identity. Stable: changing it creates a new schedule and removes the old. */
  id: string;
  job: ScheduledJobName;
  /** Five-field cron. */
  pattern: string;
  tz: string;
  description: string;
}

/**
 * Retries are for transient outages — a register that is down for ten minutes — and cheap because
 * every step is idempotent: a poll refreshes what it already has and a promotion skips what is done.
 * The failure streak in `job_heartbeats` counts attempts, so three failures in a day is one bad day.
 */
export const SCHEDULED_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: { type: "exponential", delay: 10 * 60 * 1000 },
  // A week of completed history and a month of failures: enough to see what happened, bounded.
  removeOnComplete: { age: 7 * 24 * 60 * 60, count: 200 },
  removeOnFail: { age: 30 * 24 * 60 * 60 },
};

// -----------------------------------------------------------------------------------------------
// Configuration
// -----------------------------------------------------------------------------------------------

const cron = z.string().trim().regex(/^\S+(\s+\S+){4}$/, "must be a five-field cron expression, e.g. 0 11 * * *");

const configSchema = z.object({
  /** 11:00 UTC is early afternoon in India and morning in the US, after both registers publish. */
  SCHEDULER_REGULATORY_CRON: cron.default("0 11 * * *"),
  SCHEDULER_SEND_REPORT_CRON: cron.default("30 11 * * *"),
  SCHEDULER_TIMEZONE: z
    .string()
    .trim()
    .min(1)
    .default("UTC")
    .refine((value) => {
      try {
        new Intl.DateTimeFormat("en", { timeZone: value });
        return true;
      } catch {
        return false;
      }
    }, "must be an IANA time zone name, e.g. UTC or Asia/Kolkata"),
});

export interface ScheduleConfig {
  regulatoryCron: string;
  sendReportCron: string;
  timezone: string;
}

/** Blank counts as unset, like every other optional setting here. Invalid values throw. */
export function loadScheduleConfig(source: Readonly<Record<string, string | undefined>> = process.env): ScheduleConfig {
  const present = Object.fromEntries(
    Object.entries(source).filter(([key, value]) => key.startsWith("SCHEDULER_") && (value ?? "").trim() !== ""),
  );
  const parsed = configSchema.safeParse(present);
  if (!parsed.success) throw new Error(`Invalid scheduler configuration:\n${formatIssues(parsed.error)}`);
  return {
    regulatoryCron: parsed.data.SCHEDULER_REGULATORY_CRON,
    sendReportCron: parsed.data.SCHEDULER_SEND_REPORT_CRON,
    timezone: parsed.data.SCHEDULER_TIMEZONE,
  };
}

/**
 * EXTENSION POINT for schedules, and the whole list: every scheduler that should exist.
 *
 * Deliberately not including real sending. A send on a timer would be a new entry here, in a diff
 * somebody reads, not a flag.
 */
export function buildSchedules(config: ScheduleConfig = loadScheduleConfig()): ScheduleSpec[] {
  return [
    {
      id: "daily:regulatory",
      job: REGULATORY_DAILY_JOB,
      pattern: config.regulatoryCron,
      tz: config.timezone,
      description: "Poll the Federal Register and EUR-Lex, then promote qualifying rules from sources with auto-promotion on.",
    },
    {
      id: "daily:send-dry-run",
      job: SEND_DRY_RUN_JOB,
      pattern: config.sendReportCron,
      tz: config.timezone,
      description: "Write what is waiting to send, and what the compliance gates would do with it, to the log. Sends nothing.",
    },
  ];
}

// -----------------------------------------------------------------------------------------------
// Registration
// -----------------------------------------------------------------------------------------------

export interface RegistrationResult {
  registered: string[];
  /** Schedulers that existed in Redis but are not in the registry, now removed. */
  removed: string[];
}

export async function registerSchedules(queue: Queue, specs: readonly ScheduleSpec[]): Promise<RegistrationResult> {
  for (const spec of specs) {
    // Upsert by id: an existing scheduler is updated in place, never duplicated.
    await queue.upsertJobScheduler(
      spec.id,
      { pattern: spec.pattern, tz: spec.tz },
      { name: spec.job, data: {}, opts: SCHEDULED_JOB_OPTIONS },
    );
  }

  const wanted = new Set(specs.map((spec) => spec.id));
  const removed: string[] = [];
  for (const existing of await queue.getJobSchedulers(0, -1, true)) {
    if (!wanted.has(existing.key)) {
      await queue.removeJobScheduler(existing.key);
      removed.push(existing.key);
    }
  }

  return { registered: specs.map((spec) => spec.id), removed };
}
