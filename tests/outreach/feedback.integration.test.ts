/**
 * Bounce and complaint feedback: provider payloads in, suppression list out.
 *
 * Payload fixtures follow each provider's published documentation (see lib/outreach/feedback.ts).
 */
import { createHmac } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { silentLogger } from "@/lib/logger";
import { hasActiveConsent, recordConsent } from "@/lib/outreach/consent";
import { parseFeedback } from "@/lib/outreach/feedback";
import { handleFeedbackWebhook, verifySvixSignature } from "@/lib/outreach/feedback-handler";
import {
  compliantOutreach,
  createTestPool,
  hasTestDb,
  insertContractorNear,
  insertSignal,
  resetSchema,
  truncateAll,
} from "../helpers/db";

const SECRET = "test-webhook-secret";
const ENV = { OUTREACH_WEBHOOK_SECRET: SECRET };

const sesBounce = (address: string, bounceType = "Permanent", subType = "NoEmail") => ({
  Type: "Notification",
  TopicArn: "arn:aws:sns:us-east-1:111122223333:ses-events",
  Message: JSON.stringify({
    notificationType: "Bounce",
    mail: { messageId: "0100018f", destination: [address] },
    bounce: { bounceType, bounceSubType: subType, bouncedRecipients: [{ emailAddress: address }], feedbackId: "abc" },
  }),
});

const postmarkBounce = (address: string, typeCode = 1, type = "HardBounce") => ({
  RecordType: "Bounce",
  Type: type,
  TypeCode: typeCode,
  Email: address,
  BouncedAt: "2026-09-24T10:00:00Z",
  Inactive: true,
  MessageID: "883953f4",
});

const resendBounce = (address: string, bounceType = "Permanent") => ({
  type: "email.bounced",
  created_at: "2026-09-24T10:00:00.000Z",
  data: {
    email_id: "56761188",
    to: [address],
    from: "Acme <outreach@demo.example>",
    subject: "Project near you",
    bounce: { message: "mailbox does not exist", subType: "NoEmail", type: bounceType },
  },
});

describe("parseFeedback", () => {
  it("suppresses a permanent SES bounce and ignores a transient one", () => {
    expect(parseFeedback("ses", sesBounce("gone@contractor.example")).events).toEqual([
      { address: "gone@contractor.example", reason: "hard_bounce", detail: "SES Permanent/NoEmail" },
    ]);

    const transient = parseFeedback("ses", sesBounce("full@contractor.example", "Transient", "MailboxFull"));
    expect(transient.events).toEqual([]);
    expect(transient.ignored[0]).toMatch(/not permanent/);
  });

  it("reads an SES complaint, including several recipients on the complaining domain", () => {
    const payload = {
      Type: "Notification",
      Message: JSON.stringify({
        eventType: "Complaint",
        complaint: {
          complainedRecipients: [{ emailAddress: "a@contractor.example" }, { emailAddress: "b@contractor.example" }],
          complaintFeedbackType: "abuse",
        },
      }),
    };

    expect(parseFeedback("ses", payload).events).toEqual([
      { address: "a@contractor.example", reason: "complaint", detail: "SES complaint (abuse)" },
      { address: "b@contractor.example", reason: "complaint", detail: "SES complaint (abuse)" },
    ]);
  });

  it("hands back an SNS subscription confirmation without fetching it", () => {
    const parsed = parseFeedback("ses", {
      Type: "SubscriptionConfirmation",
      SubscribeURL: "https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=xyz",
    });

    expect(parsed.events).toEqual([]);
    expect(parsed.subscribeUrl).toContain("ConfirmSubscription");
  });

  it("distinguishes a Postmark hard bounce from a soft one, and reads spam complaints", () => {
    expect(parseFeedback("postmark", postmarkBounce("gone@contractor.example")).events).toEqual([
      { address: "gone@contractor.example", reason: "hard_bounce", detail: "Postmark HardBounce" },
    ]);
    expect(parseFeedback("postmark", postmarkBounce("full@contractor.example", 4096, "SoftBounce")).events).toEqual([]);
    expect(
      parseFeedback("postmark", { RecordType: "SpamComplaint", Email: "cross@contractor.example" }).events,
    ).toEqual([{ address: "cross@contractor.example", reason: "complaint", detail: "Postmark SpamComplaint" }]);
  });

  it("reads Resend bounces and complaints, and ignores anything else", () => {
    expect(parseFeedback("resend", resendBounce("gone@contractor.example")).events).toEqual([
      { address: "gone@contractor.example", reason: "hard_bounce", detail: "Resend bounce (NoEmail)" },
    ]);
    expect(parseFeedback("resend", resendBounce("soft@contractor.example", "Transient")).events).toEqual([]);
    expect(
      parseFeedback("resend", { type: "email.delivered", data: { to: ["fine@contractor.example"] } }).ignored[0],
    ).toMatch(/not a bounce or complaint/);
  });

  it("refuses a payload that is not the shape the provider documents", () => {
    expect(() => parseFeedback("postmark", { RecordType: "Bounce", TypeCode: 1 })).toThrow(/no Email/);
    expect(() => parseFeedback("resend", { type: "email.bounced" })).toThrow(/not a JSON object/);
  });
});

describe("verifySvixSignature", () => {
  const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
  const body = JSON.stringify({ type: "email.bounced" });

  function sign(id: string, timestamp: number): Headers {
    const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
    const signature = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
    return new Headers({ "svix-id": id, "svix-timestamp": String(timestamp), "svix-signature": `v1,${signature}` });
  }

  it("accepts a correct signature", () => {
    const now = Date.now();
    expect(verifySvixSignature(sign("msg_1", Math.floor(now / 1000)), body, secret, now)).toEqual({ ok: true });
  });

  it("rejects a tampered body, a stale timestamp and missing headers", () => {
    const now = Date.now();
    const seconds = Math.floor(now / 1000);

    expect(verifySvixSignature(sign("msg_1", seconds), `${body} `, secret, now)).toMatchObject({ ok: false });
    expect(verifySvixSignature(sign("msg_1", seconds - 3600), body, secret, now)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/replay window/),
    });
    expect(verifySvixSignature(new Headers(), body, secret, now)).toMatchObject({ ok: false });
  });
});

describe.skipIf(!hasTestDb)("feedback webhook", () => {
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
    await pool.query("TRUNCATE email_suppressions, unsubscribe_tokens, consent_records CASCADE");
  });

  const post = (provider: string, payload: unknown, init: { secret?: string; env?: Record<string, string> } = {}) =>
    handleFeedbackWebhook(
      new Request(`https://app.demo.example/api/outreach/feedback/${provider}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(init.secret === undefined ? {} : { "x-webhook-secret": init.secret }) },
        body: JSON.stringify(payload),
      }),
      provider,
      { pool, env: init.env ?? ENV, logger: silentLogger },
    );

  const suppressions = async () =>
    (await pool.query("SELECT email_normalized, reason, source, note FROM email_suppressions ORDER BY email_normalized")).rows;

  it("suppresses a hard bounce, recording which provider reported it", async () => {
    const response = await post("ses", sesBounce("Gone@Contractor.example"), { secret: SECRET });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ suppressed: 1, ignored: [] });
    expect(await suppressions()).toEqual([
      {
        email_normalized: "gone@contractor.example",
        reason: "hard_bounce",
        source: "webhook:ses",
        note: "SES Permanent/NoEmail",
      },
    ]);
  });

  it("is idempotent when a provider replays an event", async () => {
    await post("postmark", postmarkBounce("gone@contractor.example"), { secret: SECRET });
    await post("postmark", postmarkBounce("gone@contractor.example"), { secret: SECRET });

    expect(await suppressions()).toHaveLength(1);
  });

  it("withdraws queued outreach and consent for the address that complained", async () => {
    const signalId = await insertSignal(pool);
    const contractorId = await insertContractorNear(pool, signalId, {
      milesFromSignal: 5,
      email: "angry@contractor.example",
    });
    await recordConsent(pool, {
      email: "angry@contractor.example",
      contractorId,
      basis: "express",
      source: "web_form",
      evidence: "form 1",
    });
    const { token, copy } = await compliantOutreach(pool, contractorId);
    await pool.query(
      `INSERT INTO matched_opportunities
         (signal_id, contractor_id, spatial_distance_miles, vector_cosine_score, match_tier, disclosure_mode,
          match_status, generated_copy, unsubscribe_token)
       VALUES ($1, $2, 5, 0.9, 'high_priority', 'full', 'outreach_queued', $3, $4)`,
      [signalId, contractorId, copy, token],
    );

    await post("resend", { type: "email.complained", data: { to: ["angry@contractor.example"] } }, { secret: SECRET });

    const { rows } = await pool.query("SELECT match_status FROM matched_opportunities");
    expect(rows).toEqual([{ match_status: "suppressed" }]);
    expect(await hasActiveConsent(pool, "angry@contractor.example")).toBe(false);
  });

  it("writes nothing without the right secret, or when the endpoint is not configured", async () => {
    expect((await post("ses", sesBounce("a@contractor.example"), { secret: "wrong" })).status).toBe(401);
    expect((await post("ses", sesBounce("a@contractor.example"))).status).toBe(401);
    expect((await post("ses", sesBounce("a@contractor.example"), { secret: SECRET, env: {} })).status).toBe(503);

    expect(await suppressions()).toEqual([]);
  });

  it("rejects an unknown provider and an unparsable body", async () => {
    expect((await post("mailgun", sesBounce("a@contractor.example"), { secret: SECRET })).status).toBe(404);
    expect((await post("postmark", { RecordType: "Bounce", TypeCode: 1 }, { secret: SECRET })).status).toBe(400);
    expect(await suppressions()).toEqual([]);
  });

  it("acknowledges an SNS subscription confirmation without suppressing anything", async () => {
    const response = await post(
      "ses",
      { Type: "SubscriptionConfirmation", SubscribeURL: "https://sns.us-east-1.amazonaws.com/?Token=xyz" },
      { secret: SECRET },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ suppressed: 0 });
    expect(await suppressions()).toEqual([]);
  });

  it("rejects a Resend event whose signature does not verify, once a signing secret is configured", async () => {
    const env = { ...ENV, OUTREACH_WEBHOOK_SIGNING_SECRET: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw" };

    const response = await post("resend", resendBounce("gone@contractor.example"), { secret: SECRET, env });

    expect(response.status).toBe(401);
    expect(await suppressions()).toEqual([]);
  });
});
