/**
 * The scheduled send report: what is waiting, written to the log, and nothing else.
 *
 * Three promises. It cannot send. It writes nothing to the database. And nothing it logs is a
 * recipient — which matters because the database's gate errors name the address they refuse.
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { EmailProvider } from "@/lib/email/providers";
import type { sendPending } from "@/lib/email/sender";
import { readHeartbeats } from "@/lib/jobs/heartbeat";
import { runSendDryRun } from "@/lib/jobs/send-dry-run";
import type { Logger, LogMeta } from "@/lib/logger";
import { createTestPool, hasTestDb, resetSchema } from "../helpers/db";

const CONFIGURED = {
  EMAIL_PROVIDER: "file",
  EMAIL_FROM_ADDRESS: "sourcing@demo.example",
  OUTREACH_SENDER_LEGAL_NAME: "Demo Works Pvt Ltd",
  OUTREACH_SENDER_POSTAL_ADDRESS: "221 Residency Road, Bengaluru 560025, India",
  OUTREACH_PUBLIC_BASE_URL: "https://app.example.com",
};

function capture(): { logger: Logger; text: () => string; lines: Array<{ level: string; message: string; meta?: LogMeta }> } {
  const lines: Array<{ level: string; message: string; meta?: LogMeta }> = [];
  const sink = (level: string) => (message: string, meta?: LogMeta) => void lines.push({ level, message, meta });
  return {
    logger: { info: sink("info"), warn: sink("warn"), error: sink("error") },
    lines,
    text: () => JSON.stringify(lines),
  };
}

describe.skipIf(!hasTestDb)("the scheduled send dry-run report", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createTestPool();
    await resetSchema(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await pool.query(
      "TRUNCATE email_deliveries, requirements, supplier_capabilities, counterparties, email_suppressions, unsubscribe_tokens, consent_records, job_heartbeats CASCADE",
    );
  });

  /** A supplier with an address and an approved intimation waiting to go. */
  async function approvedIntimation(country = "IND", email = "buyer@supplier.example"): Promise<string> {
    const counterparty = await pool.query<{ id: string }>(
      `INSERT INTO counterparties (legal_name, country_code, role, contact_name, contact_email)
       VALUES ('Supplier Works', $1, 'supplier', 'Procurement Desk', $2) RETURNING id`,
      [country, email],
    );
    const requirement = await pool.query<{ id: string }>(
      "INSERT INTO requirements (label, attributes, created_by) VALUES ('Chloride pump', '[]'::jsonb, 'Amit') RETURNING id",
    );
    const match = await pool.query<{ id: string }>(
      `INSERT INTO requirement_matches (requirement_id, counterparty_id, verdict, lead_time_weeks, gaps, score)
       VALUES ($1::uuid, $2::uuid, 'direct', 0, '[]'::jsonb, 1) RETURNING id`,
      [requirement.rows[0].id, counterparty.rows[0].id],
    );
    const intimation = await pool.query<{ id: string }>(
      `INSERT INTO requirement_intimations (match_id, urgency, subject, body, status, approved_by)
       VALUES ($1::uuid, 'soon', 'Upcoming requirement', 'We will need 400 units.', 'approved', 'Amit') RETURNING id`,
      [match.rows[0].id],
    );
    return intimation.rows[0].id;
  }

  const count = async (table: string): Promise<number> =>
    Number((await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);

  describe("when email is not configured", () => {
    it("still reports what is waiting, and says the gate evaluation was skipped", async () => {
      await approvedIntimation();
      const { logger, text, lines } = capture();

      const outcome = await runSendDryRun({ pool, logger, env: {} });

      expect(outcome.ok).toBe(true);
      expect(outcome.detail).toMatchObject({ approvedIntimations: 1, gatesEvaluated: false, skipped: "email-not-configured" });
      // The half that needs no configuration is the half that is always answerable.
      expect(text()).toContain("what is waiting");
      expect(lines.some((l) => l.level === "warn" && l.message.includes("skipped"))).toBe(true);
    });

    it("skips, saying why, when the sender identity is absent", async () => {
      const outcome = await runSendDryRun({
        pool,
        logger: capture().logger,
        env: { EMAIL_FROM_ADDRESS: "sourcing@demo.example" },
      });
      expect(outcome.detail).toMatchObject({ gatesEvaluated: false, skipped: "sender-identity-not-configured" });
    });
  });

  describe("when email is configured", () => {
    it("evaluates every gate and reports what would go", async () => {
      await approvedIntimation();
      const { logger, lines } = capture();

      const outcome = await runSendDryRun({ pool, logger, env: CONFIGURED });

      expect(outcome.ok).toBe(true);
      expect(outcome.detail).toMatchObject({ gatesEvaluated: true, considered: 1, wouldSend: 1, refused: 0 });
      expect(lines.find((l) => l.message === "Send dry-run item")?.meta).toMatchObject({
        channel: "requirement_intimation",
        outcome: "would_send",
      });
    });

    it("writes nothing: no delivery, no token, no change to the intimation", async () => {
      const id = await approvedIntimation();

      await runSendDryRun({ pool, logger: capture().logger, env: CONFIGURED });

      expect(await count("email_deliveries")).toBe(0);
      expect(await count("unsubscribe_tokens")).toBe(0);
      const { rows } = await pool.query<{ status: string }>("SELECT status FROM requirement_intimations WHERE id = $1::uuid", [id]);
      expect(rows[0].status).toBe("approved");
    });

    it("reports a real refusal as a refusal", async () => {
      // Canada requires a consent basis and none is on file: the database's gate says no.
      await approvedIntimation("CAN");

      const outcome = await runSendDryRun({ pool, logger: capture().logger, env: CONFIGURED });

      expect(outcome.detail).toMatchObject({ considered: 1, wouldSend: 0, refused: 1 });
    });
  });

  describe("it cannot send", () => {
    it("always calls the sender as a dry run, and hands it a provider that refuses to deliver", async () => {
      await approvedIntimation();
      let seen: { dryRun: boolean | undefined; provider: EmailProvider } | undefined;
      const spy = (async (_pool, provider, _config, _sender, options) => {
        seen = { dryRun: options.dryRun, provider };
        return { provider: provider.name, delivers: false, attempted: 0, sent: 0, failed: 0, refused: 0, items: [] };
      }) as typeof sendPending;

      await runSendDryRun({ pool, logger: capture().logger, env: CONFIGURED, sendPendingFn: spy });

      expect(seen?.dryRun).toBe(true);
      expect(seen?.provider.delivers).toBe(false);
      // Even if a later edit flipped the flag, there is nothing behind it that delivers.
      await expect(
        seen!.provider.send({ to: "x@y.example", toName: null, subject: "s", text: "t", headers: {}, idempotencyKey: "k" }),
      ).rejects.toThrow(/must never deliver/);
    });

    it("leaves the intimation approved and unsent after a full run", async () => {
      const id = await approvedIntimation();
      await runSendDryRun({ pool, logger: capture().logger, env: CONFIGURED });
      const { rows } = await pool.query<{ status: string; sent_at: Date | null }>(
        "SELECT status, sent_at FROM requirement_intimations WHERE id = $1::uuid",
        [id],
      );
      expect(rows[0]).toMatchObject({ status: "approved", sent_at: null });
    });
  });

  describe("what it logs", () => {
    it("never contains a recipient's address, even when the database error names it", async () => {
      // The consent refusal's own message reads "no active consent basis on file for <address>".
      await approvedIntimation("CAN", "private.person@supplier.example");
      const { logger, text } = capture();

      await runSendDryRun({ pool, logger, env: CONFIGURED });

      expect(text()).not.toContain("private.person");
      expect(text()).not.toContain("@supplier.example");
      expect(text()).toContain("<address>");
    });

    it("identifies items by id, not by name", async () => {
      const id = await approvedIntimation();
      const { logger, lines } = capture();

      await runSendDryRun({ pool, logger, env: CONFIGURED });

      expect(lines.find((l) => l.message === "Send dry-run item")?.meta).toMatchObject({ subjectId: id });
      expect(JSON.stringify(lines)).not.toContain("Supplier Works");
    });
  });

  describe("its heartbeat", () => {
    it("records a success carrying counts only", async () => {
      await approvedIntimation();
      await runSendDryRun({ pool, logger: capture().logger, env: CONFIGURED });

      const beat = (await readHeartbeats(pool)).find((b) => b.jobName === "send-dry-run");
      expect(beat?.lastSuccessAt).not.toBeNull();
      expect(JSON.stringify(beat?.lastDetail)).not.toMatch(/@|Supplier/);
    });

    it("records a failure, loudly, when the sender settings are present but wrong", async () => {
      // Absent configuration is a skip. Present-but-invalid is a defect somebody must see.
      const { logger, lines } = capture();
      const outcome = await runSendDryRun({
        pool,
        logger,
        env: { EMAIL_FROM_ADDRESS: "sourcing@demo.example", OUTREACH_SENDER_LEGAL_NAME: "Only A Name" },
      });

      expect(outcome.ok).toBe(false);
      expect(outcome.error).toMatch(/Invalid outreach sender configuration/);
      expect(lines.some((l) => l.level === "error")).toBe(true);
      const beat = (await readHeartbeats(pool)).find((b) => b.jobName === "send-dry-run");
      expect(beat).toMatchObject({ consecutiveFailures: 1, lastSuccessAt: null });
    });
  });
});
