/**
 * Commercial-email compliance for outreach: sender identification, a physical postal address, an
 * advertisement notice and a working one-click unsubscribe, appended to every message by code (never
 * by the model, which could omit or reword it), plus the suppression list those unsubscribes feed.
 *
 * What each piece is for:
 *   - US CAN-SPAM (15 U.S.C. 7704(a)(3)-(5); 16 CFR 316.4-316.5): identify the message as an
 *     advertisement, include a valid physical postal address, offer an opt-out that works for at
 *     least 30 days after sending and honour it within 10 business days.
 *   - Canada CASL (s. 6(2); CRTC Electronic Commerce Protection Regulations): identify the sender with
 *     a mailing address and a way to contact them, and an unsubscribe mechanism valid for at least 60
 *     days, honoured within 10 business days.
 *   - Australia Spam Act 2003 (ss. 17-18): accurate sender identification and a functional
 *     unsubscribe facility honoured within 5 business days.
 *   - Gmail / Yahoo bulk-sender rules (2024) and RFC 8058: `List-Unsubscribe` +
 *     `List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers.
 *
 * Unsubscribes here take effect immediately and tokens never expire, which meets every window above.
 * Migration 0006 enforces the invariants in the database: no queued or sent row for a suppressed
 * address, and every queued row carries a token issued for the recipient's current address and
 * embedded in its copy.
 *
 * Not solved here: CASL and the Spam Act also require consent (express, or implied from a
 * conspicuously published business address) before the first message. That needs a recorded consent
 * basis per recipient before Canadian or Australian contractors are mailed.
 */
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { formatIssues } from "@/lib/env";

export interface OutreachSender {
  /** Legal name of the sending business, as it should appear to recipients. */
  legalName: string;
  /** Valid physical postal address: street address, USPS PO box, or registered private mailbox. */
  postalAddress: string;
  /** Public origin of this app, e.g. https://app.example.com. Unsubscribe links are built on it. */
  publicBaseUrl: string;
  /** Optional mailto target for the `List-Unsubscribe` header, e.g. unsubscribe@example.com. */
  unsubscribeMailbox: string | null;
}

const SENDER_KEYS = [
  "OUTREACH_SENDER_LEGAL_NAME",
  "OUTREACH_SENDER_POSTAL_ADDRESS",
  "OUTREACH_PUBLIC_BASE_URL",
] as const;

const isLocalHost = (url: URL) => ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

const senderSchema = z.object({
  OUTREACH_SENDER_LEGAL_NAME: z.string().trim().min(2),
  OUTREACH_SENDER_POSTAL_ADDRESS: z
    .string()
    .trim()
    .min(10, "must be a full postal address")
    .refine((value) => /\d/.test(value), "must be a full postal address (no street, box or postal number found)"),
  OUTREACH_PUBLIC_BASE_URL: z
    .url()
    .transform((value) => new URL(value))
    .refine((url) => url.protocol === "https:" || isLocalHost(url), "must be https (http is allowed for localhost only)")
    .transform((url) => url.origin),
  OUTREACH_UNSUBSCRIBE_MAILBOX: z.email().optional(),
});

/**
 * The sender identity, or `null` when none is configured. Outreach is never queued without one.
 * Setting some but not all of the variables is an error, not a silent `null`.
 */
export function loadOutreachSender(source: Readonly<Record<string, string | undefined>>): OutreachSender | null {
  const present = SENDER_KEYS.filter((key) => (source[key] ?? "").trim() !== "");
  if (present.length === 0) return null;
  const parsed = senderSchema.safeParse({
    ...Object.fromEntries(SENDER_KEYS.map((key) => [key, source[key]])),
    OUTREACH_UNSUBSCRIBE_MAILBOX: source.OUTREACH_UNSUBSCRIBE_MAILBOX?.trim() || undefined,
  });
  if (!parsed.success) {
    throw new Error(`Invalid outreach sender configuration:\n${formatIssues(parsed.error)}`);
  }
  return {
    legalName: parsed.data.OUTREACH_SENDER_LEGAL_NAME,
    postalAddress: parsed.data.OUTREACH_SENDER_POSTAL_ADDRESS,
    publicBaseUrl: parsed.data.OUTREACH_PUBLIC_BASE_URL,
    unsubscribeMailbox: parsed.data.OUTREACH_UNSUBSCRIBE_MAILBOX ?? null,
  };
}

const TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUnsubscribeToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN_PATTERN.test(value);
}

/** The page a person opens from the footer link: explains, then confirms with one button. */
export function unsubscribePageUrl(sender: OutreachSender, token: string): string {
  return `${sender.publicBaseUrl}/unsubscribe?token=${encodeURIComponent(token)}`;
}

/** The RFC 8058 one-click endpoint mail clients POST to. */
export function oneClickUnsubscribeUrl(sender: OutreachSender, token: string): string {
  return `${sender.publicBaseUrl}/api/unsubscribe?token=${encodeURIComponent(token)}`;
}

/** Headers the sender must attach to every outreach message (RFC 2369 + RFC 8058). */
export function listUnsubscribeHeaders(sender: OutreachSender, token: string): Record<string, string> {
  const targets = [`<${oneClickUnsubscribeUrl(sender, token)}>`];
  if (sender.unsubscribeMailbox) targets.push(`<mailto:${sender.unsubscribeMailbox}?subject=unsubscribe>`);
  return {
    "List-Unsubscribe": targets.join(", "),
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}

/** The fixed footer. Plain text, so it survives every client, and no model ever writes it. */
export function renderComplianceFooter(sender: OutreachSender, token: string): string {
  return [
    "--",
    `This is a commercial message (advertisement) from ${sender.legalName}.`,
    `${sender.legalName}, ${sender.postalAddress}`,
    `To stop receiving these emails, unsubscribe here: ${unsubscribePageUrl(sender, token)}`,
    "Unsubscribing takes effect immediately.",
  ].join("\n");
}

/** Model-written copy ("Subject: ...", blank line, body) with the footer appended to the body. */
export function composeOutreachMessage(copy: string, sender: OutreachSender, token: string): string {
  return `${copy.trimEnd()}\n\n${renderComplianceFooter(sender, token)}`;
}

export function normalizeEmail(address: string): string {
  return address.trim().toLowerCase();
}

type Queryable = Pick<Pool | PoolClient, "query">;

/**
 * The unsubscribe token for each address, issuing one where none exists. Tokens are per address, so
 * every message to an address carries the same link and it keeps working indefinitely.
 */
export async function issueUnsubscribeTokens(db: Queryable, addresses: readonly string[]): Promise<Map<string, string>> {
  const normalized = [...new Set(addresses.map(normalizeEmail))];
  if (normalized.length === 0) return new Map();
  await db.query(
    `INSERT INTO unsubscribe_tokens (email_normalized)
     SELECT unnest($1::text[])
     ON CONFLICT (email_normalized) DO NOTHING`,
    [normalized],
  );
  const { rows } = await db.query<{ email_normalized: string; token: string }>(
    "SELECT email_normalized, token FROM unsubscribe_tokens WHERE email_normalized = ANY ($1::text[])",
    [normalized],
  );
  return new Map(rows.map((row) => [row.email_normalized, row.token]));
}

export type SuppressionReason = "unsubscribe" | "complaint" | "hard_bounce" | "manual" | "legal_request";

/** Add an address to the suppression list. Idempotent; pending outreach to it is withdrawn by trigger. */
export async function suppressEmail(
  db: Queryable,
  address: string,
  reason: SuppressionReason,
  source: string,
  note?: string,
): Promise<void> {
  await db.query(
    `INSERT INTO email_suppressions (email_normalized, reason, source, note)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (email_normalized) DO NOTHING`,
    [normalizeEmail(address), reason, source, note ?? null],
  );
}

export type UnsubscribeOutcome = "unsubscribed" | "already_unsubscribed" | "unknown_token";

/**
 * Honour an unsubscribe token. Safe to repeat. The outcome deliberately never reveals the address, so
 * a guessed or leaked token discloses nothing but its own validity.
 */
export async function unsubscribeByToken(db: Queryable, token: string, source: string): Promise<UnsubscribeOutcome> {
  if (!isUnsubscribeToken(token)) return "unknown_token";
  const { rows } = await db.query<{ inserted: boolean }>(
    `WITH target AS (SELECT email_normalized FROM unsubscribe_tokens WHERE token = $1::uuid),
          added AS (
            INSERT INTO email_suppressions (email_normalized, reason, source)
            SELECT email_normalized, 'unsubscribe', $2 FROM target
            ON CONFLICT (email_normalized) DO NOTHING
            RETURNING 1
          )
     SELECT EXISTS (SELECT 1 FROM added) AS inserted FROM target`,
    [token, source],
  );
  if (rows.length === 0) return "unknown_token";
  return rows[0].inserted ? "unsubscribed" : "already_unsubscribed";
}
