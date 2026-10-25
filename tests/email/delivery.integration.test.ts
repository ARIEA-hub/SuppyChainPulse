/**
 * The delivery gate (migration 0021), and the sender that runs behind it.
 *
 * These are the tests that matter most in this feature, because the gate is the only thing standing
 * between a bug in ordinary code and an unlawful email. Each one breaks a rule and asserts the
 * database refuses — not the application, the database, which holds whatever the calling code does.
 */
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { EmailProvider } from "@/lib/email/providers";
import { loadEmailConfig } from "@/lib/email/providers";
import { abandonDelivery, sendPending, sendingPosture, stuckDeliveries } from "@/lib/email/sender";
import { silentLogger } from "@/lib/logger";
import { issueUnsubscribeTokens, suppressEmail, type OutreachSender } from "@/lib/outreach/compliance";
import { recordConsent } from "@/lib/outreach/consent";
import { createTestPool, hasTestDb, resetSchema, truncateAll } from "../helpers/db";

const SENDER: OutreachSender = {
  legalName: "Demo Works Pvt Ltd",
  postalAddress: "221 Residency Road, Bengaluru 560025, India",
  publicBaseUrl: "https://app.example.com",
  unsubscribeMailbox: null,
};
const CONFIG = loadEmailConfig({ EMAIL_FROM_ADDRESS: "sourcing@demo.example" });

/** Records what it was asked to send; fails on demand. Never touches a network. */
class FakeProvider implements EmailProvider {
  readonly name = "file" as const;
  readonly delivers = false;
  readonly sent: Array<{ to: string; subject: string; text: string; headers: Record<string, string> }> = [];
  constructor(private readonly failWith: Error | null = null) {}
  async send(message: {
    to: string;
    subject: string;
    text: string;
    headers: Record<string, string>;
  }): Promise<{ providerMessageId: string }> {
    if (this.failWith !== null) throw this.failWith;
    this.sent.push(message);
    return { providerMessageId: `fake:${this.sent.length}` };
  }
}

describe.skipIf(!hasTestDb)("email delivery", () => {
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
    await pool.query(
      "TRUNCATE email_deliveries, requirements, supplier_capabilities, counterparties, email_suppressions, unsubscribe_tokens, consent_records CASCADE",
    );
  });

  /** A supplier with an address, a capability, an approved intimation, and nothing else in its way. */
  async function approvedIntimation(
    options: { email?: string | null; country?: string; approvedBy?: string } = {},
  ): Promise<{ intimationId: string; counterpartyId: string; recipient: string }> {
    const email = options.email === undefined ? "buyer@supplier.example" : options.email;
    const { rows: cp } = await pool.query<{ id: string }>(
      `INSERT INTO counterparties (legal_name, country_code, role, contact_name, contact_email)
       VALUES ('Supplier Works', $1, 'supplier', 'Procurement Desk', $2) RETURNING id`,
      [options.country ?? "IND", email],
    );
    const counterpartyId = cp[0].id;

    const { rows: req } = await pool.query<{ id: string }>(
      `INSERT INTO requirements (label, attributes, created_by)
       VALUES ('Chloride-service pump', '[]'::jsonb, 'Amit') RETURNING id`,
    );
    const { rows: match } = await pool.query<{ id: string }>(
      `INSERT INTO requirement_matches (requirement_id, counterparty_id, verdict, lead_time_weeks, gaps, score)
       VALUES ($1::uuid, $2::uuid, 'direct', 0, '[]'::jsonb, 1) RETURNING id`,
      [req[0].id, counterpartyId],
    );
    const { rows: intimation } = await pool.query<{ id: string }>(
      `INSERT INTO requirement_intimations (match_id, urgency, subject, body, status, approved_by)
       VALUES ($1::uuid, 'soon', 'Upcoming requirement', 'We will need 400 units.', 'approved', $2)
       RETURNING id`,
      [match[0].id, options.approvedBy ?? "Amit"],
    );
    return { intimationId: intimation[0].id, counterpartyId, recipient: email ?? "" };
  }

  async function tokenFor(address: string): Promise<string> {
    return (await issueUnsubscribeTokens(pool, [address])).get(address) as string;
  }

  /** Insert straight into the ledger, bypassing the sender, to test the gate on its own. */
  function insertDelivery(overrides: Record<string, unknown>): Promise<unknown> {
    const row = {
      channel: "requirement_intimation",
      recipient: "buyer@supplier.example",
      subject: "Upcoming requirement",
      provider: "file",
      attempted_by: "Amit",
      ...overrides,
    } as Record<string, string>;
    return pool.query(
      `INSERT INTO email_deliveries
         (channel, subject_id, recipient, unsubscribe_token, subject, rendered_body, provider, idempotency_key, attempted_by)
       VALUES ($1, $2::uuid, $3, $4::uuid, $5, $6, $7, $8, $9)`,
      [
        row.channel,
        row.subject_id,
        row.recipient,
        row.unsubscribe_token,
        row.subject,
        row.rendered_body,
        row.provider,
        row.idempotency_key ?? `k-${Math.random()}`,
        row.attempted_by,
      ],
    );
  }

  describe("the gate refuses", () => {
    it("a recipient on the suppression list", async () => {
      const { intimationId, recipient } = await approvedIntimation();
      const token = await tokenFor(recipient);
      await suppressEmail(pool, recipient, "unsubscribe", "test");

      await expect(
        insertDelivery({
          subject_id: intimationId,
          unsubscribe_token: token,
          rendered_body: `Body. ${token}`,
        }),
      ).rejects.toThrow(/has opted out or is suppressed/);
    });

    it("a token that was issued for somebody else's address", async () => {
      const { intimationId, recipient } = await approvedIntimation();
      const otherToken = await tokenFor("someone.else@example.com");

      await expect(
        insertDelivery({
          subject_id: intimationId,
          recipient,
          unsubscribe_token: otherToken,
          rendered_body: `Body. ${otherToken}`,
        }),
      ).rejects.toThrow(/issued for a different address/);
    });

    it("a body that does not carry its own unsubscribe link", async () => {
      const { intimationId, recipient } = await approvedIntimation();
      const token = await tokenFor(recipient);

      await expect(
        insertDelivery({ subject_id: intimationId, unsubscribe_token: token, rendered_body: "Body with no link." }),
      ).rejects.toThrow(/does not contain its unsubscribe link/);
    });

    it("an intimation that is only drafted", async () => {
      const { intimationId, recipient } = await approvedIntimation();
      await pool.query(
        "UPDATE requirement_intimations SET status = 'drafted', approved_by = NULL WHERE id = $1::uuid",
        [intimationId],
      );
      const token = await tokenFor(recipient);

      await expect(
        insertDelivery({ subject_id: intimationId, unsubscribe_token: token, rendered_body: `Body. ${token}` }),
      ).rejects.toThrow(/a draft is not permission to send/);
    });

    it("an address that is not the one the record now holds", async () => {
      const { intimationId, counterpartyId } = await approvedIntimation();
      const token = await tokenFor("old@supplier.example");
      await pool.query("UPDATE counterparties SET contact_email = 'new@supplier.example' WHERE id = $1::uuid", [
        counterpartyId,
      ]);

      await expect(
        insertDelivery({
          subject_id: intimationId,
          recipient: "old@supplier.example",
          unsubscribe_token: token,
          rendered_body: `Body. ${token}`,
        }),
      ).rejects.toThrow(/re-compose it/);
    });

    it("a country that requires consent when none is on file", async () => {
      const { intimationId, recipient } = await approvedIntimation({ country: "CAN" });
      const token = await tokenFor(recipient);

      await expect(
        insertDelivery({ subject_id: intimationId, unsubscribe_token: token, rendered_body: `Body. ${token}` }),
      ).rejects.toThrow(/no active consent basis on file/);
    });

    it("but allows that same message once consent is recorded", async () => {
      const { intimationId, recipient } = await approvedIntimation({ country: "CAN" });
      await recordConsent(pool, {
        email: recipient,
        basis: "express",
        source: "web_form",
        evidence: "form 42",
      });
      const token = await tokenFor(recipient);

      await expect(
        insertDelivery({ subject_id: intimationId, unsubscribe_token: token, rendered_body: `Body. ${token}` }),
      ).resolves.toBeTruthy();
    });

    it("a second live delivery for the same subject", async () => {
      const { intimationId, recipient } = await approvedIntimation();
      const token = await tokenFor(recipient);
      const row = { subject_id: intimationId, unsubscribe_token: token, rendered_body: `Body. ${token}` };

      await insertDelivery({ ...row, idempotency_key: "first" });
      // This is what makes sending twice impossible, and it holds against two senders at once.
      await expect(insertDelivery({ ...row, idempotency_key: "second" })).rejects.toThrow(
        /uq_delivery_live_per_subject/,
      );
    });

    it("but allows a retry after the first attempt failed", async () => {
      const { intimationId, recipient } = await approvedIntimation();
      const token = await tokenFor(recipient);
      const row = { subject_id: intimationId, unsubscribe_token: token, rendered_body: `Body. ${token}` };

      await insertDelivery({ ...row, idempotency_key: "first" });
      await pool.query(
        "UPDATE email_deliveries SET status = 'failed', error = 'timeout', completed_at = clock_timestamp()",
      );
      await expect(insertDelivery({ ...row, idempotency_key: "second" })).resolves.toBeTruthy();
    });
  });

  describe("the ledger is evidence", () => {
    it("cannot be deleted, and a settled row cannot be rewritten", async () => {
      const { intimationId, recipient } = await approvedIntimation();
      const token = await tokenFor(recipient);
      await insertDelivery({ subject_id: intimationId, unsubscribe_token: token, rendered_body: `Body. ${token}` });

      await pool.query(
        "UPDATE email_deliveries SET status = 'sent', provider_message_id = 'x', completed_at = clock_timestamp()",
      );

      await expect(pool.query("DELETE FROM email_deliveries")).rejects.toThrow(/append-only/);
      await expect(pool.query("UPDATE email_deliveries SET status = 'failed', error = 'rewritten'")).rejects.toThrow(
        /already sent/,
      );
      // Rewriting only the result, without touching status, is the subtler version of the same edit.
      await expect(pool.query("UPDATE email_deliveries SET provider_message_id = 'forged'")).rejects.toThrow(
        /already sent/,
      );
    });
  });

  describe("suppression reaches what has already been approved", () => {
    it("withholds an approved intimation when its recipient opts out", async () => {
      const { intimationId, recipient } = await approvedIntimation();

      await suppressEmail(pool, recipient, "complaint", "feedback:test");

      const { rows } = await pool.query<{ status: string; withheld_reason: string }>(
        "SELECT status, withheld_reason FROM requirement_intimations WHERE id = $1::uuid",
        [intimationId],
      );
      expect(rows[0].status).toBe("withheld");
      expect(rows[0].withheld_reason).toMatch(/suppression list \(complaint\)/);
    });
  });

  describe("the sender", () => {
    it("sends an approved intimation, with the footer and the one-click headers", async () => {
      const { intimationId } = await approvedIntimation();
      const provider = new FakeProvider();

      const outcome = await sendPending(pool, provider, CONFIG, SENDER, { operator: "Amit", logger: silentLogger });

      expect(outcome).toMatchObject({ attempted: 1, sent: 1, failed: 0, refused: 0 });
      expect(provider.sent[0].subject).toBe("Upcoming requirement");
      expect(provider.sent[0].text).toContain("commercial message (advertisement)");
      expect(provider.sent[0].headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");

      const { rows } = await pool.query<{ status: string; sent_at: string | null }>(
        "SELECT status, sent_at FROM requirement_intimations WHERE id = $1::uuid",
        [intimationId],
      );
      expect(rows[0].status).toBe("sent");
      expect(rows[0].sent_at).not.toBeNull();
    });

    it("records a provider failure and leaves the intimation approved for another try", async () => {
      const { intimationId } = await approvedIntimation();
      const provider = new FakeProvider(new Error("connect ETIMEDOUT"));

      const outcome = await sendPending(pool, provider, CONFIG, SENDER, { operator: "Amit", logger: silentLogger });

      expect(outcome).toMatchObject({ sent: 0, failed: 1 });
      const { rows } = await pool.query<{ status: string }>(
        "SELECT status FROM requirement_intimations WHERE id = $1::uuid",
        [intimationId],
      );
      expect(rows[0].status).toBe("approved");
      const ledger = await pool.query<{ status: string; error: string }>("SELECT status, error FROM email_deliveries");
      expect(ledger.rows[0]).toMatchObject({ status: "failed", error: "connect ETIMEDOUT" });
    });

    it("refuses an approved intimation with nowhere to send, without touching the provider", async () => {
      await approvedIntimation({ email: null });
      const provider = new FakeProvider();

      const outcome = await sendPending(pool, provider, CONFIG, SENDER, { operator: "Amit", logger: silentLogger });

      expect(outcome).toMatchObject({ refused: 1, sent: 0 });
      expect(outcome.items[0].reason).toMatch(/nowhere to send/);
      expect(provider.sent).toHaveLength(0);
    });

    it("writes nothing at all on a dry run, having run every check", async () => {
      await approvedIntimation();
      const provider = new FakeProvider();

      const outcome = await sendPending(pool, provider, CONFIG, SENDER, {
        operator: "Amit",
        dryRun: true,
        logger: silentLogger,
      });

      expect(outcome.items[0].outcome).toBe("would_send");
      expect(provider.sent).toHaveLength(0);
      const { rows } = await pool.query<{ n: string }>("SELECT count(*) AS n FROM email_deliveries");
      expect(Number(rows[0].n)).toBe(0);
    });

    it("reports a refusal on a dry run as the refusal it would really be", async () => {
      const { recipient } = await approvedIntimation();
      await suppressEmail(pool, recipient, "manual", "test");
      // Suppression withholds the intimation, so re-approve to isolate the gate rather than the trigger.
      await pool.query("UPDATE requirement_intimations SET status = 'approved', withheld_reason = NULL");

      const outcome = await sendPending(pool, new FakeProvider(), CONFIG, SENDER, {
        operator: "Amit",
        dryRun: true,
        logger: silentLogger,
      });

      expect(outcome.refused).toBe(1);
      expect(outcome.items[0].reason).toMatch(/opted out or is suppressed/);
    });

    it("does not send a drafted intimation", async () => {
      const { intimationId } = await approvedIntimation();
      await pool.query(
        "UPDATE requirement_intimations SET status = 'drafted', approved_by = NULL WHERE id = $1::uuid",
        [intimationId],
      );

      const outcome = await sendPending(pool, new FakeProvider(), CONFIG, SENDER, {
        operator: "Amit",
        logger: silentLogger,
      });
      expect(outcome.attempted).toBe(0);
    });
  });

  describe("deliveries that were claimed and never settled", () => {
    it("are reported rather than guessed at, and settled by a named person", async () => {
      const { intimationId, recipient } = await approvedIntimation();
      const token = await tokenFor(recipient);
      await insertDelivery({ subject_id: intimationId, unsubscribe_token: token, rendered_body: `Body. ${token}` });
      await pool.query("UPDATE email_deliveries SET started_at = clock_timestamp() - interval '2 hours'");

      const stuck = await stuckDeliveries(pool);
      expect(stuck).toHaveLength(1);
      expect(stuck[0].minutesStuck).toBeGreaterThanOrEqual(119);

      await expect(abandonDelivery(pool, stuck[0].id, "delivered", "Amit", "")).rejects.toThrow(/who decided and why/);

      await abandonDelivery(pool, stuck[0].id, "delivered", "Amit", "SES console shows it went");
      const { rows } = await pool.query<{ status: string }>(
        "SELECT status FROM requirement_intimations WHERE id = $1::uuid",
        [intimationId],
      );
      expect(rows[0].status).toBe("sent");
      expect(await stuckDeliveries(pool)).toHaveLength(0);
    });

    it("cannot be settled twice", async () => {
      const { intimationId, recipient } = await approvedIntimation();
      const token = await tokenFor(recipient);
      await insertDelivery({ subject_id: intimationId, unsubscribe_token: token, rendered_body: `Body. ${token}` });
      const [stuck] = await stuckDeliveries(pool, 0);

      await abandonDelivery(pool, stuck.id, "lost", "Amit", "no record at the provider");
      await expect(abandonDelivery(pool, stuck.id, "delivered", "Amit", "changed my mind")).rejects.toThrow(
        /not in flight/,
      );
    });
  });

  describe("posture", () => {
    it("counts what is waiting and what has gone", async () => {
      await approvedIntimation();
      expect(await sendingPosture(pool)).toMatchObject({ approvedIntimations: 1, sent: 0, lastSentAt: null });

      await sendPending(pool, new FakeProvider(), CONFIG, SENDER, { operator: "Amit", logger: silentLogger });

      const after = await sendingPosture(pool);
      expect(after).toMatchObject({ approvedIntimations: 0, sent: 1, failed: 0, stuck: 0 });
      expect(after.lastSentAt).not.toBeNull();
    });
  });
});
