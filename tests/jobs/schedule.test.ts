/**
 * What is scheduled, and what is not.
 *
 * The most important assertion here is a negative one: nothing in the schedule sends mail. Real
 * sending stays a command with a person's name on it, so adding it to a timer has to be a visible
 * change to this list rather than a quiet edit to a worker.
 */
import { describe, expect, it } from "vitest";
import { SEND_DRY_RUN_JOB } from "@/lib/jobs/heartbeat";
import { REGULATORY_DAILY_JOB } from "@/lib/jobs/regulatory-daily";
import { buildSchedules, loadScheduleConfig, SCHEDULED_JOB_OPTIONS } from "@/lib/jobs/schedule";

describe("schedule configuration", () => {
  it("defaults to a daily run after both registers have published", () => {
    expect(loadScheduleConfig({})).toEqual({ regulatoryCron: "0 11 * * *", sendReportCron: "30 11 * * *", timezone: "UTC" });
  });

  it("reads overrides", () => {
    expect(
      loadScheduleConfig({ SCHEDULER_REGULATORY_CRON: "15 4 * * *", SCHEDULER_TIMEZONE: "Asia/Kolkata" }),
    ).toMatchObject({ regulatoryCron: "15 4 * * *", timezone: "Asia/Kolkata" });
  });

  it("treats blank as unset", () => {
    expect(loadScheduleConfig({ SCHEDULER_REGULATORY_CRON: "", SCHEDULER_TIMEZONE: "  " })).toMatchObject({
      regulatoryCron: "0 11 * * *",
      timezone: "UTC",
    });
  });

  it("refuses something that is not a five-field cron expression", () => {
    expect(() => loadScheduleConfig({ SCHEDULER_REGULATORY_CRON: "daily" })).toThrow(/five-field cron/);
    expect(() => loadScheduleConfig({ SCHEDULER_REGULATORY_CRON: "0 11 * *" })).toThrow(/five-field cron/);
  });

  it("refuses a time zone that does not exist", () => {
    expect(() => loadScheduleConfig({ SCHEDULER_TIMEZONE: "Mars/Olympus" })).toThrow(/IANA time zone/);
  });
});

describe("the schedule", () => {
  const specs = buildSchedules(loadScheduleConfig({}));

  it("is exactly the regulatory run and the dry-run report", () => {
    expect(specs.map((s) => [s.id, s.job])).toEqual([
      ["daily:regulatory", REGULATORY_DAILY_JOB],
      ["daily:send-dry-run", SEND_DRY_RUN_JOB],
    ]);
  });

  it("does not schedule real sending, and offers no setting that does", () => {
    // A send on a timer would be a new entry in this list, in a diff somebody reads.
    for (const spec of specs) {
      expect(spec.job).not.toMatch(/^send$|deliver|outreach/);
      expect(spec.description).toMatch(/Sends nothing|Poll/);
    }
    expect(specs.find((s) => s.job === SEND_DRY_RUN_JOB)?.description).toMatch(/Sends nothing/);
  });

  it("runs the promotion after the polls by sharing a job, not by hoping clock times line up", () => {
    // One job with sequential steps; there is no separate promotion schedule to drift out of order.
    expect(specs.filter((s) => s.job.includes("promote"))).toHaveLength(0);
  });

  it("has unique scheduler ids, since registration upserts by id", () => {
    expect(new Set(specs.map((s) => s.id)).size).toBe(specs.length);
  });

  it("takes patterns and zone from configuration", () => {
    const custom = buildSchedules({ regulatoryCron: "1 2 * * *", sendReportCron: "3 4 * * *", timezone: "Europe/Paris" });
    expect(custom.map((s) => [s.pattern, s.tz])).toEqual([
      ["1 2 * * *", "Europe/Paris"],
      ["3 4 * * *", "Europe/Paris"],
    ]);
  });
});

describe("job options", () => {
  it("retries transient failures with backoff and keeps failed jobs for a month", () => {
    expect(SCHEDULED_JOB_OPTIONS.attempts).toBe(3);
    expect(SCHEDULED_JOB_OPTIONS.backoff).toMatchObject({ type: "exponential" });
    expect(SCHEDULED_JOB_OPTIONS.removeOnFail).toMatchObject({ age: 30 * 24 * 60 * 60 });
  });
});
