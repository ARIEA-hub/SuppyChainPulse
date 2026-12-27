/**
 * Bounce and complaint feedback: turning a provider's webhook into suppression-list entries.
 *
 * Acting on this is not optional housekeeping. Continuing to mail an address that hard-bounced, or
 * one whose owner pressed "report spam", is what destroys a sending domain's reputation — and under
 * CAN-SPAM a complaint is an opt-out in substance, whatever route it arrived by. Every event handled
 * here therefore ends in `email_suppressions`, which (via migration 0007) also withdraws any consent
 * on file and pulls back anything queued for that address.
 *
 * Supported providers, with payloads taken from their documentation (checked 2026-09-24):
 *   - `ses`      — Amazon SES via SNS. Envelope `{Type, Message}` where `Message` is JSON text;
 *                  `notificationType`/`eventType` of `Bounce` or `Complaint`.
 *                  https://docs.aws.amazon.com/ses/latest/dg/event-publishing-retrieving-sns-contents.html
 *   - `postmark` — `RecordType` of `Bounce` or `SpamComplaint`; `TypeCode` 1 is a hard bounce.
 *                  https://postmarkapp.com/developer/webhooks/bounce-webhook
 *   - `resend`   — `type` of `email.bounced` or `email.complained`, recipients in `data.to`.
 *                  https://resend.com/docs/webhooks/emails/bounced
 *
 * **Only permanent failures suppress.** A transient bounce (full mailbox, greylisting, message too
 * large) says nothing about whether the address is real, and suppressing on one silently discards a
 * valid recipient — the same failure mode as the silent trade-dropping this codebase already fixed
 * once. Transient events are parsed, counted and ignored.
 */
import type { Pool, PoolClient } from "pg";
import { normalizeEmail, suppressEmail, type SuppressionReason } from "@/lib/outreach/compliance";

export const FEEDBACK_PROVIDERS = ["ses", "postmark", "resend"] as const;
export type FeedbackProvider = (typeof FEEDBACK_PROVIDERS)[number];

export function isFeedbackProvider(value: string): value is FeedbackProvider {
  return (FEEDBACK_PROVIDERS as readonly string[]).includes(value);
}

export interface FeedbackEvent {
  address: string;
  /** Only the reasons that justify permanent suppression. */
  reason: Extract<SuppressionReason, "hard_bounce" | "complaint">;
  /** Free text kept on the suppression row: bounce subtype, diagnostic code, complaint type. */
  detail: string;
}

export interface ParsedFeedback {
  events: FeedbackEvent[];
  /** Events understood but deliberately not acted on, with the reason. */
  ignored: string[];
  /** An SNS subscription confirmation URL, which an operator must open. Never fetched here. */
  subscribeUrl?: string;
}

export class FeedbackParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FeedbackParseError";
  }
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new FeedbackParseError(`${what} is not a JSON object`);
  }
  return value as Record<string, unknown>;
}

function addressesOf(list: unknown, field: string): string[] {
  if (!Array.isArray(list)) return [];
  return list
    .map((entry) => (typeof entry === "string" ? entry : (asRecord(entry, "recipient")[field] as string | undefined)))
    .filter((address): address is string => typeof address === "string" && address.includes("@"));
}

/** Amazon SES notifications delivered through SNS. */
function parseSes(body: Record<string, unknown>): ParsedFeedback {
  if (body.Type === "SubscriptionConfirmation") {
    const url = typeof body.SubscribeURL === "string" ? body.SubscribeURL : undefined;
    return { events: [], ignored: ["SNS subscription confirmation: confirm it from the AWS console"], subscribeUrl: url };
  }
  // A Notification wraps the SES event as JSON *text*; a directly posted SES event has no envelope.
  const inner =
    body.Type === "Notification" && typeof body.Message === "string"
      ? asRecord(JSON.parse(body.Message), "SNS Message")
      : body;

  const kind = (inner.eventType ?? inner.notificationType) as string | undefined;
  if (kind === "Bounce") {
    const bounce = asRecord(inner.bounce, "bounce");
    const addresses = addressesOf(bounce.bouncedRecipients, "emailAddress");
    if (bounce.bounceType !== "Permanent") {
      return { events: [], ignored: [`${bounce.bounceType}/${bounce.bounceSubType} bounce is not permanent`] };
    }
    return {
      events: addresses.map((address) => ({
        address,
        reason: "hard_bounce" as const,
        detail: `SES Permanent/${String(bounce.bounceSubType ?? "unknown")}`,
      })),
      ignored: [],
    };
  }
  if (kind === "Complaint") {
    const complaint = asRecord(inner.complaint, "complaint");
    return {
      events: addressesOf(complaint.complainedRecipients, "emailAddress").map((address) => ({
        address,
        reason: "complaint" as const,
        detail: `SES complaint (${String(complaint.complaintFeedbackType ?? "unspecified")})`,
      })),
      ignored: [],
    };
  }
  return { events: [], ignored: [`SES event "${kind ?? "unknown"}" is not a bounce or complaint`] };
}

/** Postmark: TypeCode 1 is HardBounce; SpamComplaint arrives as its own RecordType. */
function parsePostmark(body: Record<string, unknown>): ParsedFeedback {
  const record = body.RecordType;
  const address = typeof body.Email === "string" ? body.Email : null;
  if (record === "SpamComplaint") {
    if (!address) throw new FeedbackParseError("Postmark SpamComplaint has no Email");
    return { events: [{ address, reason: "complaint", detail: "Postmark SpamComplaint" }], ignored: [] };
  }
  if (record === "Bounce") {
    if (!address) throw new FeedbackParseError("Postmark Bounce has no Email");
    const type = String(body.Type ?? "unknown");
    if (body.TypeCode !== 1) return { events: [], ignored: [`Postmark ${type} (TypeCode ${String(body.TypeCode)}) is not a hard bounce`] };
    return { events: [{ address, reason: "hard_bounce", detail: `Postmark ${type}` }], ignored: [] };
  }
  return { events: [], ignored: [`Postmark RecordType "${String(record)}" is not a bounce or complaint`] };
}

/** Resend: `email.bounced` is already permanent-only, but the subtype is kept for the record. */
function parseResend(body: Record<string, unknown>): ParsedFeedback {
  const type = body.type;
  const data = asRecord(body.data, "data");
  const addresses = addressesOf(data.to, "email");
  if (type === "email.complained") {
    return { events: addresses.map((address) => ({ address, reason: "complaint" as const, detail: "Resend complaint" })), ignored: [] };
  }
  if (type === "email.bounced") {
    const bounce = data.bounce === undefined ? {} : asRecord(data.bounce, "bounce");
    if (bounce.type !== undefined && bounce.type !== "Permanent") {
      return { events: [], ignored: [`Resend bounce type ${String(bounce.type)} is not permanent`] };
    }
    return {
      events: addresses.map((address) => ({
        address,
        reason: "hard_bounce" as const,
        detail: `Resend bounce (${String(bounce.subType ?? "unspecified")})`,
      })),
      ignored: [],
    };
  }
  return { events: [], ignored: [`Resend event "${String(type)}" is not a bounce or complaint`] };
}

export function parseFeedback(provider: FeedbackProvider, payload: unknown): ParsedFeedback {
  const body = asRecord(payload, "payload");
  switch (provider) {
    case "ses":
      return parseSes(body);
    case "postmark":
      return parsePostmark(body);
    case "resend":
      return parseResend(body);
  }
}

type Queryable = Pick<Pool | PoolClient, "query">;

/**
 * Write the events to the suppression list, and record that the provider reported each one.
 * Idempotent: a replayed webhook changes nothing.
 *
 * Both writes are needed. The suppression list keeps the first reason an address was suppressed
 * for and never changes it, so a complaint about an address that had already bounced would not show
 * there; `feedback_events` is what the complaint rate counts from.
 */
export async function ingestFeedback(
  db: Queryable,
  provider: FeedbackProvider,
  events: readonly FeedbackEvent[],
): Promise<{ suppressed: string[] }> {
  const suppressed: string[] = [];
  for (const event of events) {
    await suppressEmail(db, event.address, event.reason, `webhook:${provider}`, event.detail);
    await db.query(
      `INSERT INTO feedback_events (email_normalized, kind, source, detail)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (email_normalized, kind) DO NOTHING`,
      [normalizeEmail(event.address), event.reason, `webhook:${provider}`, event.detail ?? null],
    );
    suppressed.push(normalizeEmail(event.address));
  }
  return { suppressed: [...new Set(suppressed)] };
}
