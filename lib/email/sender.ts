/**
 * The sender.
 *
 * Two queues feed it — matches the pipeline put in `outreach_queued`, and intimations a person
 * approved — and both leave by the same door, because both are commercial email and the law does
 * not care which part of the system wrote them.
 *
 * **The ordering is the design.** For each message:
 *
 *   1. open a transaction, re-read the subject row under a lock;
 *   2. insert the `sending` delivery row, which is where the compliance gate runs;
 *   3. commit — the claim is now durable;
 *   4. call the provider, with nothing held open;
 *   5. settle the delivery, and move the subject row only if it succeeded.
 *
 * Committing before the network call is deliberate and is the opposite of what feels tidy. If the
 * provider call and the database write shared a transaction, a crash between them would roll back
 * the record of an email that had already gone out — the one failure mode that cannot be repaired,
 * because nothing left behind would say it happened. A row stuck in `sending` is recoverable: it
 * says "we do not know", which is true, and `stuckDeliveries` surfaces it for a person to resolve.
 *
 * Sending twice is prevented by the partial unique index on `(channel, subject_id)`, not by any
 * check in this file. Two senders racing produce one delivery and one unique violation.
 */
import type { Pool, PoolClient } from "pg";
import { checkDns, describeShortfall, type DnsReport } from "@/lib/email/dns";
import { EmailSendError, type EmailConfig, type EmailProvider } from "@/lib/email/providers";
import { renderIntimation, renderQueuedMatch, type OutboundEmail } from "@/lib/email/message";
import { consoleLogger, type Logger } from "@/lib/logger";
import {
  issueUnsubscribeTokens,
  listUnsubscribeHeaders,
  normalizeEmail,
  type OutreachSender,
} from "@/lib/outreach/compliance";

export type DeliveryChannel = "match_outreach" | "requirement_intimation";

export interface Sendable {
  channel: DeliveryChannel;
  subjectId: string;
  recipient: string;
  recipientName: string | null;
  /** Present for a queued match, which was composed with its token already embedded. */
  queuedCopy: string | null;
  /** Present for an intimation, which is stored unrendered. */
  subject: string | null;
  body: string | null;
  /** The token the match was queued with. Intimations get one issued at send time. */
  unsubscribeToken: string | null;
  label: string;
}

export type ItemOutcome = "sent" | "failed" | "refused" | "would_send";

export interface SendItem {
  channel: DeliveryChannel;
  subjectId: string;
  recipient: string;
  label: string;
  outcome: ItemOutcome;
  /** Why it was refused or how it failed; `null` when it went. */
  reason: string | null;
  providerMessageId: string | null;
}

export interface SendOutcome {
  provider: string;
  /** False for `file`, so a caller can say "nothing left the machine" and be right. */
  delivers: boolean;
  attempted: number;
  sent: number;
  failed: number;
  refused: number;
  items: SendItem[];
}

export interface SendOptions {
  operator: string;
  limit?: number;
  channels?: readonly DeliveryChannel[];
  /** Run every check and compose every message, then roll back. Nothing is written or sent. */
  dryRun?: boolean;
  logger?: Logger;
}

const DEFAULT_LIMIT = 50;

export class UnauthenticatedDomainError extends Error {
  constructor(readonly report: DnsReport) {
    super(
      `${report.domain} cannot prove it sent this mail:\n  ` +
        describeShortfall(report).join("\n  ") +
        "\n\nGmail and Yahoo file unauthenticated bulk mail as spam, and a domain that earns that " +
        "reputation keeps it long after the records are fixed. Run `npm run outreach:dns` for the " +
        "records to publish, or set EMAIL_SKIP_DNS_CHECK_REASON to proceed anyway.",
    );
    this.name = "UnauthenticatedDomainError";
  }
}

/**
 * Refuse to send from a domain that cannot authenticate itself.
 *
 * Checked once per run rather than per message, and skipped entirely for a provider that delivers
 * nothing. The override is a reason string rather than a boolean: a deployment that genuinely has
 * to send before DNS propagates can say so, and the reason is logged.
 */
export async function assertDomainAuthenticated(config: EmailConfig, provider: EmailProvider, logger: Logger): Promise<void> {
  if (!provider.delivers) return;
  if (config.EMAIL_SKIP_DNS_CHECK_REASON !== undefined) {
    logger.warn("Sender authentication check skipped", { reason: config.EMAIL_SKIP_DNS_CHECK_REASON });
    return;
  }
  const report = await checkDns({
    provider: config.EMAIL_PROVIDER,
    fromAddress: config.EMAIL_FROM_ADDRESS,
    dkimSelector: config.EMAIL_DKIM_SELECTOR ?? null,
    dmarcReportTo: config.DMARC_REPORT_EMAIL ?? null,
  });
  if (!report.authenticated) throw new UnauthenticatedDomainError(report);
}

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Queued matches, oldest first.
 *
 * The recipient is read from `contractors` rather than from anything cached on the match, so a
 * change of address since queueing shows up as the mismatch the gate refuses rather than as a
 * message to the old address. (0006 already re-queues on address change; this is the backstop.)
 */
export async function loadSendableMatches(pool: Pool, limit: number): Promise<Sendable[]> {
  const { rows } = await pool.query<{
    id: string;
    recipient: string;
    company_name: string;
    generated_copy: string;
    unsubscribe_token: string;
  }>(
    `SELECT mo.id,
            normalize_email(c.contact_email) AS recipient,
            c.company_name,
            mo.generated_copy,
            mo.unsubscribe_token::text AS unsubscribe_token
       FROM matched_opportunities mo
       JOIN contractors c ON c.id = mo.contractor_id
      WHERE mo.match_status = 'outreach_queued'
        AND mo.generated_copy IS NOT NULL
        AND mo.unsubscribe_token IS NOT NULL
      ORDER BY mo.created_at
      LIMIT $1`,
    [limit],
  );
  return rows.map((row) => ({
    channel: "match_outreach" as const,
    subjectId: row.id,
    recipient: row.recipient,
    recipientName: row.company_name,
    queuedCopy: row.generated_copy,
    subject: null,
    body: null,
    unsubscribeToken: row.unsubscribe_token,
    label: row.company_name,
  }));
}

/** Approved intimations, oldest approval first. A draft is not permission and is not loaded. */
export async function loadSendableIntimations(pool: Pool, limit: number): Promise<Sendable[]> {
  const { rows } = await pool.query<{
    id: string;
    recipient: string | null;
    contact_name: string | null;
    legal_name: string;
    subject: string;
    body: string;
  }>(
    `SELECT i.id,
            counterparty_recipient(cp.id) AS recipient,
            cp.contact_name,
            cp.legal_name,
            i.subject,
            i.body
       FROM requirement_intimations i
       JOIN requirement_matches m ON m.id = i.match_id
       JOIN counterparties cp ON cp.id = m.counterparty_id
      WHERE i.status = 'approved'
      ORDER BY i.drafted_at
      LIMIT $1`,
    [limit],
  );
  return rows.map((row) => ({
    channel: "requirement_intimation" as const,
    subjectId: row.id,
    recipient: row.recipient ?? "",
    recipientName: row.contact_name ?? row.legal_name,
    queuedCopy: null,
    subject: row.subject,
    body: row.body,
    unsubscribeToken: null,
    label: row.legal_name,
  }));
}

/** What would be composed for this item, footer and headers included. */
function compose(item: Sendable, token: string, sender: OutreachSender, attempt: number): OutboundEmail {
  const rendered =
    item.queuedCopy !== null
      ? renderQueuedMatch(item.queuedCopy, token)
      : renderIntimation({ subject: item.subject ?? "", body: item.body ?? "" }, sender, token);

  return {
    to: item.recipient,
    toName: item.recipientName,
    subject: rendered.subject,
    text: rendered.body,
    headers: listUnsubscribeHeaders(sender, token),
    // Derived, never random: the same attempt at the same message produces the same key, so a retry
    // after a lost response is deduplicated by the provider as well as by our unique index.
    idempotencyKey: `${item.channel}:${item.subjectId}:${attempt}`,
  };
}

/** How many deliveries have already been tried for this subject, so the next key does not collide. */
async function attemptNumber(client: PoolClient, item: Sendable): Promise<number> {
  const { rows } = await client.query<{ n: string }>(
    "SELECT count(*) AS n FROM email_deliveries WHERE channel = $1 AND subject_id = $2::uuid",
    [item.channel, item.subjectId],
  );
  return Number(rows[0].n) + 1;
}

/**
 * Claim one item: lock its subject row, then insert the `sending` delivery. The insert is where the
 * gate runs, so a refusal here is a compliance answer, not a bug.
 */
async function claim(
  client: PoolClient,
  item: Sendable,
  message: OutboundEmail,
  token: string,
  config: EmailConfig,
  operator: string,
): Promise<string> {
  if (item.channel === "match_outreach") {
    await client.query("SELECT 1 FROM matched_opportunities WHERE id = $1::uuid FOR UPDATE", [item.subjectId]);
  } else {
    await client.query("SELECT 1 FROM requirement_intimations WHERE id = $1::uuid FOR UPDATE", [item.subjectId]);
  }

  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO email_deliveries
       (channel, subject_id, recipient, unsubscribe_token, subject, rendered_body,
        provider, idempotency_key, attempted_by)
     VALUES ($1, $2::uuid, $3, $4::uuid, $5, $6, $7, $8, $9)
     RETURNING id`,
    [
      item.channel,
      item.subjectId,
      item.recipient,
      token,
      message.subject,
      message.text,
      config.EMAIL_PROVIDER,
      message.idempotencyKey,
      operator,
    ],
  );
  return rows[0].id;
}

/** Record the result and, only on success, move the subject row forward. */
async function settle(
  pool: Pool,
  deliveryId: string,
  item: Sendable,
  result: { providerMessageId: string } | { error: string },
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if ("providerMessageId" in result) {
      await client.query(
        `UPDATE email_deliveries
            SET status = 'sent', provider_message_id = $2, completed_at = clock_timestamp()
          WHERE id = $1::uuid`,
        [deliveryId, result.providerMessageId],
      );
      if (item.channel === "match_outreach") {
        await client.query(
          "UPDATE matched_opportunities SET match_status = 'outreach_sent', sent_at = clock_timestamp() WHERE id = $1::uuid",
          [item.subjectId],
        );
      } else {
        await client.query(
          "UPDATE requirement_intimations SET status = 'sent', sent_at = clock_timestamp() WHERE id = $1::uuid",
          [item.subjectId],
        );
      }
    } else {
      // The subject row is left where it was. A failed attempt frees the unique index slot, so the
      // next run tries again — which is right for a timeout and harmless for a hard rejection,
      // because the same rejection will be recorded again rather than a message going out twice.
      await client.query(
        `UPDATE email_deliveries
            SET status = 'failed', error = $2, completed_at = clock_timestamp()
          WHERE id = $1::uuid`,
        [deliveryId, result.error],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Send what is waiting.
 *
 * `dryRun` composes every message and runs the gate on every one, then rolls back: the refusals it
 * reports are the real refusals, which is the only honest way to answer "what would happen if I ran
 * this". It never calls the provider.
 */
export async function sendPending(
  pool: Pool,
  provider: EmailProvider,
  config: EmailConfig,
  sender: OutreachSender,
  options: SendOptions,
): Promise<SendOutcome> {
  const logger = options.logger ?? consoleLogger;
  const limit = options.limit ?? DEFAULT_LIMIT;
  const channels = options.channels ?? (["match_outreach", "requirement_intimation"] as const);

  // Before anything is claimed: a run that would be filed as spam should not start.
  if (options.dryRun !== true) await assertDomainAuthenticated(config, provider, logger);

  const items: Sendable[] = [
    ...(channels.includes("match_outreach") ? await loadSendableMatches(pool, limit) : []),
    ...(channels.includes("requirement_intimation") ? await loadSendableIntimations(pool, limit) : []),
  ].slice(0, limit);

  const outcome: SendOutcome = {
    provider: provider.name,
    delivers: provider.delivers,
    attempted: items.length,
    sent: 0,
    failed: 0,
    refused: 0,
    items: [],
  };

  for (const item of items) {
    const record = (result: Omit<SendItem, "channel" | "subjectId" | "recipient" | "label">): void => {
      outcome.items.push({
        channel: item.channel,
        subjectId: item.subjectId,
        recipient: item.recipient,
        label: item.label,
        ...result,
      });
    };

    if (item.recipient === "") {
      outcome.refused += 1;
      record({ outcome: "refused", reason: "No contact address on file, so there is nowhere to send.", providerMessageId: null });
      continue;
    }

    const client = await pool.connect();
    let deliveryId: string;
    let message: OutboundEmail;
    try {
      await client.query("BEGIN");
      // A match carries the token it was queued with; an intimation gets the recipient's current
      // one, issuing it if this is the first message to that address.
      const token =
        item.unsubscribeToken ??
        (await issueUnsubscribeTokens(client, [item.recipient])).get(normalizeEmail(item.recipient));
      if (token === undefined) throw new Error("Could not issue an unsubscribe token for this address.");

      message = compose(item, token, sender, await attemptNumber(client, item));
      deliveryId = await claim(client, item, message, token, config, options.operator);

      if (options.dryRun) {
        await client.query("ROLLBACK");
        record({ outcome: "would_send", reason: null, providerMessageId: null });
        continue;
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      outcome.refused += 1;
      record({ outcome: "refused", reason: describe(error), providerMessageId: null });
      logger.warn("Delivery refused", { channel: item.channel, subjectId: item.subjectId, reason: describe(error) });
      continue;
    } finally {
      client.release();
    }

    try {
      const { providerMessageId } = await provider.send(message);
      await settle(pool, deliveryId, item, { providerMessageId });
      outcome.sent += 1;
      record({ outcome: "sent", reason: null, providerMessageId });
      logger.info("Delivered", { channel: item.channel, subjectId: item.subjectId, provider: provider.name });
    } catch (error) {
      const reason = error instanceof EmailSendError ? error.message : describe(error);
      await settle(pool, deliveryId, item, { error: reason });
      outcome.failed += 1;
      record({ outcome: "failed", reason, providerMessageId: null });
      logger.error("Delivery failed", { channel: item.channel, subjectId: item.subjectId, reason });
    }
  }

  return outcome;
}

export interface StuckDelivery {
  id: string;
  channel: DeliveryChannel;
  subjectId: string;
  recipient: string;
  provider: string;
  startedAt: string;
  minutesStuck: number;
}

/**
 * Deliveries that were claimed and never settled — the process died between the provider call and
 * the result. Whether the message went out is genuinely unknown, so nothing here guesses: it is
 * reported, and `abandonDelivery` requires a person to say which way they are calling it.
 */
export async function stuckDeliveries(pool: Pool, olderThanMinutes = 15): Promise<StuckDelivery[]> {
  const { rows } = await pool.query<{
    id: string;
    channel: DeliveryChannel;
    subject_id: string;
    recipient: string;
    provider: string;
    started_at: string;
    minutes: string;
  }>(
    `SELECT id, channel, subject_id, recipient, provider,
            to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS started_at,
            round(extract(epoch FROM clock_timestamp() - started_at) / 60)::text AS minutes
       FROM email_deliveries
      WHERE status = 'sending'
        AND started_at < clock_timestamp() - make_interval(mins => $1::int)
      ORDER BY started_at`,
    [olderThanMinutes],
  );
  return rows.map((row) => ({
    id: row.id,
    channel: row.channel,
    subjectId: row.subject_id,
    recipient: row.recipient,
    provider: row.provider,
    startedAt: row.started_at,
    minutesStuck: Number(row.minutes),
  }));
}

/**
 * Settle a stuck delivery by hand.
 *
 * `delivered` marks it sent and moves the subject row, for when the provider's own dashboard shows
 * the message went. `lost` marks it failed and frees the subject for another attempt — which means
 * accepting the risk of a duplicate, so the note is not optional.
 */
export async function abandonDelivery(
  pool: Pool,
  deliveryId: string,
  verdict: "delivered" | "lost",
  decidedBy: string,
  note: string,
): Promise<void> {
  if (decidedBy.trim() === "" || note.trim() === "") {
    throw new Error("Settling a stuck delivery by hand needs both who decided and why.");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ channel: DeliveryChannel; subject_id: string }>(
      // `status` is varchar(10). Without the casts Postgres deduces varchar from the assignment and
      // text from the comparisons, then refuses the statement for deducing two types for one
      // parameter — the same trap `decideIntimation` hit.
      `UPDATE email_deliveries
          SET status = $2::text,
              provider_message_id = CASE WHEN $2::text = 'sent' THEN coalesce(provider_message_id, 'manual:' || $3::text) ELSE provider_message_id END,
              error = CASE WHEN $2::text = 'failed' THEN $3::text ELSE error END,
              completed_at = clock_timestamp()
        WHERE id = $1::uuid AND status::text = 'sending'
        RETURNING channel, subject_id`,
      [deliveryId, verdict === "delivered" ? "sent" : "failed", `${decidedBy}: ${note}`],
    );
    if (rows.length === 0) {
      throw new Error("That delivery is not in flight — it has already been settled, or does not exist.");
    }

    if (verdict === "delivered") {
      const { channel, subject_id: subjectId } = rows[0];
      if (channel === "match_outreach") {
        await client.query(
          "UPDATE matched_opportunities SET match_status = 'outreach_sent', sent_at = clock_timestamp() WHERE id = $1::uuid",
          [subjectId],
        );
      } else {
        await client.query(
          "UPDATE requirement_intimations SET status = 'sent', sent_at = clock_timestamp() WHERE id = $1::uuid",
          [subjectId],
        );
      }
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export interface SendingPosture {
  queuedMatches: number;
  approvedIntimations: number;
  sent: number;
  failed: number;
  stuck: number;
  lastSentAt: string | null;
}

/** What the console shows: what is waiting, what went, and what needs a human. */
export async function sendingPosture(pool: Pool): Promise<SendingPosture> {
  const { rows } = await pool.query<Record<string, string | null>>(
    `SELECT (SELECT count(*) FROM matched_opportunities WHERE match_status = 'outreach_queued')::text AS queued_matches,
            (SELECT count(*) FROM requirement_intimations WHERE status = 'approved')::text AS approved_intimations,
            (SELECT count(*) FROM email_deliveries WHERE status = 'sent')::text AS sent,
            (SELECT count(*) FROM email_deliveries WHERE status = 'failed')::text AS failed,
            (SELECT count(*) FROM email_deliveries WHERE status = 'sending')::text AS stuck,
            (SELECT to_char(max(completed_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
               FROM email_deliveries WHERE status = 'sent') AS last_sent_at`,
  );
  const row = rows[0];
  return {
    queuedMatches: Number(row.queued_matches),
    approvedIntimations: Number(row.approved_intimations),
    sent: Number(row.sent),
    failed: Number(row.failed),
    stuck: Number(row.stuck),
    lastSentAt: row.last_sent_at,
  };
}
