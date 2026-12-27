/**
 * The three silent-failure checks against a real database, and the snapshot and readouts built on
 * them.
 *
 * One clock throughout: every test takes a real `now`, builds its fixtures relative to it, and
 * passes it to the checks. The stuck-delivery check measures against the database's own clock, so
 * those fixtures are stamped with `clock_timestamp()` and never with a date written into the test.
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { recordFailure, recordSuccess } from "@/lib/jobs/heartbeat";
import {
  exitCodeFor,
  HEALTH_CHECKS,
  loadHealthConfig,
  runHealthChecks,
  type HealthFinding,
} from "@/lib/operations/health";
import { buildReadouts } from "@/lib/operations/readout";
import { loadOperationsSnapshot } from "@/lib/operations/snapshot";
import { ingestFeedback } from "@/lib/outreach/feedback";
import { loadPipelineConfig } from "@/lib/pipeline/config";
import { createTestPool, hasTestDb, resetSchema } from "../helpers/db";

const CONFIG = loadHealthConfig({});

interface SourceFacts {
  sources: Array<{
    code: string;
    stale: boolean;
    ageDays: number;
    neverPolled: boolean;
    lastError: string | null;
    consecutiveFailures: number;
  }>;
}

describe.skipIf(!hasTestDb)("silent-failure health checks", () => {
  let pool: Pool;
  let now: Date;
  const daysAgo = (days: number): string => new Date(now.getTime() - days * 86_400_000).toISOString();

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
    // These tests insert delivery rows directly to build rates and stuck states. The compliance
    // trigger has its own suite; here it would demand a full approved intimation behind each of a
    // thousand rows. Reset per file, so this reaches no other test.
    await pool.query("ALTER TABLE email_deliveries DISABLE TRIGGER USER");
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    now = new Date();
    await pool.query("TRUNCATE email_deliveries, email_suppressions, feedback_events, unsubscribe_tokens, job_heartbeats CASCADE");
    // Every source starts freshly registered and never polled.
    await pool.query("UPDATE regulatory_sources SET enabled = (api_base IS NOT NULL), last_polled_at = NULL, created_at = $1::timestamptz", [
      daysAgo(0.5),
    ]);
  });

  const run = async (): Promise<Record<string, HealthFinding>> =>
    Object.fromEntries((await runHealthChecks(pool, CONFIG, now)).map((f) => [f.id, f]));

  describe("a regulatory source that has stopped being polled", () => {
    it("is fine for a source registered half a day ago and not yet polled", async () => {
      expect((await run())["source-freshness"].status).toBe("ok");
    });

    it("is fine when every pollable source succeeded inside the window", async () => {
      await pool.query("UPDATE regulatory_sources SET last_polled_at = $1::timestamptz", [daysAgo(1)]);
      expect((await run())["source-freshness"]).toMatchObject({ status: "ok", severity: "ok" });
    });

    it("needs attention when one has gone past the window", async () => {
      await pool.query("UPDATE regulatory_sources SET last_polled_at = $1::timestamptz", [daysAgo(1)]);
      await pool.query("UPDATE regulatory_sources SET last_polled_at = $1::timestamptz WHERE code = 'EU_EURLEX'", [daysAgo(4)]);

      const result = (await run())["source-freshness"];

      expect(result).toMatchObject({ status: "attention", severity: "attention" });
      const stale = (result.facts as SourceFacts).sources.filter((s) => s.stale);
      expect(stale.map((s) => s.code)).toEqual(["EU_EURLEX"]);
      expect(stale[0].ageDays).toBeCloseTo(4, 0);
    });

    it("is judged by the configured number of days", async () => {
      await pool.query("UPDATE regulatory_sources SET last_polled_at = $1::timestamptz", [daysAgo(4)]);
      const relaxed = await runHealthChecks(pool, loadHealthConfig({ HEALTH_SOURCE_STALE_DAYS: "7" }), now);
      expect(relaxed.find((f) => f.id === "source-freshness")?.status).toBe("ok");
    });

    it("counts a source that has never worked once it has been registered long enough", async () => {
      await pool.query("UPDATE regulatory_sources SET created_at = $1::timestamptz", [daysAgo(10)]);

      const result = (await run())["source-freshness"];

      expect(result.status).toBe("attention");
      expect((result.facts as SourceFacts).sources.every((s) => s.neverPolled && s.stale)).toBe(true);
    });

    it("takes a scheduled job's success as a poll", async () => {
      await pool.query("UPDATE regulatory_sources SET last_polled_at = $1::timestamptz", [daysAgo(9)]);
      await recordSuccess(pool, "poll:US_FEDERAL_REGISTER");
      await recordSuccess(pool, "poll:EU_EURLEX");

      expect((await run())["source-freshness"].status).toBe("ok");
    });

    it("does not count a failing attempt as a poll", async () => {
      // A job that fails every night attempts every night. Reading attempts would call it healthy.
      await pool.query("UPDATE regulatory_sources SET last_polled_at = $1::timestamptz", [daysAgo(6)]);
      await recordFailure(pool, "poll:US_FEDERAL_REGISTER", new Error("503 from the register"));
      await recordFailure(pool, "poll:US_FEDERAL_REGISTER", new Error("503 from the register"));

      const result = (await run())["source-freshness"];

      expect(result.status).toBe("attention");
      const federal = (result.facts as SourceFacts).sources.find((s) => s.code === "US_FEDERAL_REGISTER");
      expect(federal).toMatchObject({ stale: true, consecutiveFailures: 2, lastError: expect.stringContaining("503") });
    });

    it("stops reporting an old error once the job has recovered", async () => {
      await recordFailure(pool, "poll:US_FEDERAL_REGISTER", new Error("503 from the register"));
      await recordSuccess(pool, "poll:US_FEDERAL_REGISTER");

      const federal = ((await run())["source-freshness"].facts as SourceFacts).sources.find(
        (s) => s.code === "US_FEDERAL_REGISTER",
      );
      expect(federal).toMatchObject({ lastError: null, consecutiveFailures: 0 });
    });

    it("ignores sources that are not pollable, however old", async () => {
      // Manual sources are registered for provenance; nothing is meant to poll them.
      await pool.query("UPDATE regulatory_sources SET last_polled_at = $1::timestamptz", [daysAgo(1)]);
      await pool.query("UPDATE regulatory_sources SET created_at = $1::timestamptz WHERE api_base IS NULL", [daysAgo(400)]);

      expect((await run())["source-freshness"].status).toBe("ok");
    });

    it("has no data, not a clean bill, when nothing is pollable", async () => {
      await pool.query("UPDATE regulatory_sources SET enabled = FALSE");
      expect((await run())["source-freshness"]).toMatchObject({ status: "no_data", severity: "ok" });
    });
  });

  describe("deliveries stuck in sending", () => {
    async function delivery(status: "sending" | "sent" | "failed", startedMinutesAgo = 0): Promise<string> {
      const recipient = `r${Math.random().toString(36).slice(2)}@stuck.example`;
      await pool.query("INSERT INTO unsubscribe_tokens (email_normalized) VALUES ($1)", [recipient]);
      // $2 is cast everywhere it appears: used bare as a varchar column's value and again in a CASE
      // against a text literal, Postgres deduces two types for it and refuses the statement.
      await pool.query(
        `INSERT INTO email_deliveries
           (channel, subject_id, recipient, unsubscribe_token, subject, rendered_body, provider, idempotency_key,
            attempted_by, status, provider_message_id, error, started_at, completed_at)
         SELECT 'requirement_intimation', gen_random_uuid(), $1::text, t.token, 's', 'b', 'file',
                'k-' || gen_random_uuid()::text, 'test', $2::text,
                CASE WHEN $2::text = 'sent' THEN 'm-' || gen_random_uuid()::text END,
                CASE WHEN $2::text = 'failed' THEN 'boom' END,
                clock_timestamp() - make_interval(mins => $3::int),
                CASE WHEN $2::text = 'sending' THEN NULL ELSE clock_timestamp() END
           FROM unsubscribe_tokens t WHERE t.email_normalized = $1::text`,
        [recipient, status, startedMinutesAgo],
      );
      return recipient;
    }

    it("is fine with nothing in flight", async () => {
      expect((await run())["stuck-deliveries"]).toMatchObject({ status: "ok", severity: "ok" });
    });

    it("is fine for a delivery that has only just started", async () => {
      await delivery("sending", 1);
      expect((await run())["stuck-deliveries"].status).toBe("ok");
    });

    it("needs attention for deliveries claimed and never settled", async () => {
      await delivery("sending", 600);
      await delivery("sending", 120);

      const result = (await run())["stuck-deliveries"];

      expect(result).toMatchObject({ status: "attention", severity: "attention" });
      expect(result.facts).toMatchObject({ count: 2, thresholdMinutes: 15, oldestMinutes: expect.any(Number) });
      expect((result.facts as { oldestMinutes: number }).oldestMinutes).toBeGreaterThanOrEqual(599);
    });

    it("ignores deliveries that settled, whether they succeeded or failed", async () => {
      await delivery("sent");
      await delivery("failed");
      expect((await run())["stuck-deliveries"].status).toBe("ok");
    });

    it("reports delivery ids and never a recipient's address", async () => {
      const recipient = await delivery("sending", 600);

      const result = (await run())["stuck-deliveries"];

      expect(JSON.stringify(result)).not.toContain(recipient);
      expect((result.facts as { deliveryIds: string[] }).deliveryIds).toHaveLength(1);
    });
  });

  describe("complaint and bounce rate", () => {
    /** `count` messages sent `ageDays` before now, each to its own recipient. */
    async function sent(count: number, ageDays = 1, tag = "a"): Promise<string[]> {
      const { rows } = await pool.query<{ addr: string }>(
        `WITH r AS (SELECT 'u' || g::text || '-' || $4::text || '@bulk.example' AS addr FROM generate_series(1, $1::int) g),
              t AS (INSERT INTO unsubscribe_tokens (email_normalized)
                    SELECT addr FROM r ON CONFLICT DO NOTHING RETURNING token, email_normalized)
         INSERT INTO email_deliveries
           (channel, subject_id, recipient, unsubscribe_token, subject, rendered_body, provider, idempotency_key,
            attempted_by, status, provider_message_id, started_at, completed_at)
         SELECT 'requirement_intimation', gen_random_uuid(), t.email_normalized, t.token, 's', 'b', 'file',
                'k-' || gen_random_uuid()::text, 'test', 'sent', 'm-' || gen_random_uuid()::text,
                $2::timestamptz - make_interval(days => $3::int),
                $2::timestamptz - make_interval(days => $3::int)
           FROM t
         RETURNING recipient AS addr`,
        [count, now.toISOString(), ageDays, tag],
      );
      return rows.map((row) => row.addr);
    }

    const suppress = (addresses: string[], reason: "complaint" | "hard_bounce" | "unsubscribe") =>
      pool.query(
        `INSERT INTO email_suppressions (email_normalized, reason, source)
         SELECT unnest($1::text[]), $2::text, 'test' ON CONFLICT DO NOTHING`,
        [addresses, reason],
      );

    it("has no data, not 0%, when nothing has been sent", async () => {
      const result = (await run())["complaint-rate"];

      expect(result).toMatchObject({ status: "no_data", severity: "ok" });
      expect(result.facts).toMatchObject({ sent: 0, complaintRate: null, bounceRate: null });
    });

    it("has no data when the only sends are outside the window", async () => {
      await sent(50, 45);
      expect((await run())["complaint-rate"].status).toBe("no_data");
    });

    it("is fine, with a real zero, when mail went out and nobody complained", async () => {
      await sent(2000);
      const result = (await run())["complaint-rate"];

      expect(result.status).toBe("ok");
      // Zero complaints out of 2000 is a measurement; zero out of nothing is not.
      expect(result.facts).toMatchObject({ sent: 2000, complaints: 0, complaintRate: 0, bounceRate: 0 });
    });

    it("needs attention at Gmail's recommended ceiling of 0.10%", async () => {
      const addresses = await sent(1000);
      await suppress(addresses.slice(0, 1), "complaint");
      expect((await run())["complaint-rate"]).toMatchObject({ status: "attention", severity: "attention" });
    });

    it("is blocked at Gmail's limit of 0.30%, and not below it", async () => {
      const addresses = await sent(1000);
      await suppress(addresses.slice(0, 2), "complaint");
      expect((await run())["complaint-rate"].status).toBe("attention");

      await suppress(addresses.slice(2, 3), "complaint");
      expect((await run())["complaint-rate"]).toMatchObject({ status: "blocked", severity: "blocked" });
    });

    it("counts a complaint about an address that was already suppressed for another reason", async () => {
      // The suppression list keeps only the first reason and never changes it, so a complaint that
      // arrives after an unsubscribe or a bounce used to vanish from the rate that says "stop sending".
      const addresses = await sent(1000);
      const three = addresses.slice(0, 3);
      await suppress(three, "unsubscribe");

      await ingestFeedback(
        pool,
        "resend",
        three.map((address) => ({ address, reason: "complaint" as const, detail: "test" })),
      );
      // A replayed webhook changes nothing.
      await ingestFeedback(
        pool,
        "resend",
        three.map((address) => ({ address, reason: "complaint" as const, detail: "test" })),
      );

      const result = (await run())["complaint-rate"];
      expect(result.facts).toMatchObject({ complaints: 3 });
      expect(result).toMatchObject({ status: "blocked" });
    });

    it("refuses to edit or delete a recorded complaint", async () => {
      const [address] = await sent(1);
      await ingestFeedback(pool, "resend", [{ address, reason: "complaint", detail: "test" }]);
      await expect(pool.query("DELETE FROM feedback_events")).rejects.toThrow(/append-only/);
      await expect(pool.query("UPDATE feedback_events SET kind = 'hard_bounce'")).rejects.toThrow(/append-only/);
    });

    it("explains a bounce-driven alert as bounces, not as spam reports", async () => {
      const addresses = await sent(1000);
      await suppress(addresses.slice(0, 50), "hard_bounce");

      const finding = (await run())["complaint-rate"];
      const check = HEALTH_CHECKS.find((c) => c.id === "complaint-rate")!;
      const plain = check.describe(finding as never).plain;

      expect(finding.facts).toMatchObject({ driver: "bounces" });
      expect(plain.detail).toMatch(/50 of 1000 emails bounced for good/);
      expect(plain.detail).toMatch(/0 of 1000 emails were reported as spam/); // stated, but as context
    });

    it("counts only complaints from the people actually mailed in the window", async () => {
      // A manual or imported suppression for an address we never sent to is not a complaint about us.
      const addresses = await sent(1000);
      await suppress(["stranger-1@elsewhere.example", "stranger-2@elsewhere.example", "stranger-3@elsewhere.example"], "complaint");
      await suppress(addresses.slice(0, 5), "unsubscribe");

      const result = (await run())["complaint-rate"];
      expect(result.status).toBe("ok");
      expect(result.facts).toMatchObject({ complaints: 0 });
    });

    it("tracks hard bounces on their own thresholds, which are this system's rather than Gmail's", async () => {
      const addresses = await sent(1000);
      await suppress(addresses.slice(0, 20), "hard_bounce");
      expect((await run())["complaint-rate"]).toMatchObject({ status: "attention", facts: { driver: "bounces" } });

      await suppress(addresses.slice(20, 50), "hard_bounce");
      expect((await run())["complaint-rate"].status).toBe("blocked");
    });

    it("says so when complaints and bounces are both the problem", async () => {
      const addresses = await sent(1000);
      await suppress(addresses.slice(0, 1), "complaint");
      await suppress(addresses.slice(1, 25), "hard_bounce");
      expect((await run())["complaint-rate"].facts).toMatchObject({ driver: "both" });
    });

    it("reports how noisy a small sample is", async () => {
      const addresses = await sent(40);
      await suppress(addresses.slice(0, 1), "complaint");

      const result = (await run())["complaint-rate"];

      // One complaint in forty is 2.5%: true, and far too volatile to treat as a trend.
      expect(result.status).toBe("blocked");
      expect(result.facts).toMatchObject({ oneComplaintRate: 1 / 40 });
    });
  });

  describe("the registry, run together", () => {
    it("returns one finding per registered check, in registry order", async () => {
      const findings = await runHealthChecks(pool, CONFIG, now);
      expect(findings.map((f) => f.id)).toEqual(HEALTH_CHECKS.map((c) => c.id));
    });

    it("reports a check that cannot read its table as could-not-check, and the rest still run", async () => {
      await pool.query("ALTER TABLE job_heartbeats RENAME TO job_heartbeats_moved");
      try {
        const findings = await runHealthChecks(pool, CONFIG, now);
        const freshness = findings.find((f) => f.id === "source-freshness") as HealthFinding;

        expect(freshness).toMatchObject({ status: "could_not_check", severity: "attention", facts: null });
        expect(freshness.error).toMatch(/job_heartbeats/);
        expect(findings.find((f) => f.id === "complaint-rate")?.status).toBe("no_data");
        expect(exitCodeFor(findings)).toBe(3);
      } finally {
        await pool.query("ALTER TABLE job_heartbeats_moved RENAME TO job_heartbeats");
      }
    });
  });

  describe("in the operations snapshot and its three readouts", () => {
    it("is part of the snapshot, one finding per check", async () => {
      const snapshot = await loadOperationsSnapshot(pool, loadPipelineConfig({}), { now });
      expect(snapshot.health.map((f) => f.id)).toEqual(HEALTH_CHECKS.map((c) => c.id));
    });

    it("reaches all three readouts with the same severity", async () => {
      await pool.query("UPDATE regulatory_sources SET created_at = $1::timestamptz", [daysAgo(10)]);

      const snapshot = await loadOperationsSnapshot(pool, loadPipelineConfig({}), { now });
      const readouts = buildReadouts(snapshot);

      for (const finding of snapshot.health) {
        for (const mode of ["plain", "business", "technical"] as const) {
          const item = readouts[mode].items.find((entry) => entry.id === finding.id);
          expect(item, `${finding.id} in ${mode}`).toBeDefined();
          expect(item?.severity).toBe(finding.severity);
        }
      }
      // Both sources are stale, so the plain reader is told something needs a look.
      expect(readouts.plain.items.find((i) => i.id === "source-freshness")?.severity).toBe("attention");
      expect(readouts.plain.headline).not.toBe("Everything is working");
    });
  });
});
