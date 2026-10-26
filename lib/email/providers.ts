/**
 * The four ways a message can leave, and the configuration that picks one.
 *
 * `file` is the default and writes a `.eml` to disk instead of sending. That is not a stub: it is
 * what makes the rest of the system exercisable end to end — the gate runs, the ledger is written,
 * the footer and headers are real, and the only thing that does not happen is the part that cannot
 * be undone. A deployment that has never set `EMAIL_PROVIDER` cannot mail anybody by accident.
 *
 * The three real providers are the three whose bounce and complaint webhooks `lib/outreach/feedback`
 * already parses. Adding a provider that can send but whose bounces nobody reads would quietly
 * destroy a sending domain's reputation, so the two lists are deliberately the same list.
 *
 * API payloads checked against provider documentation on 2026-10-23:
 *   - Postmark  https://postmarkapp.com/developer/api/email-api
 *   - Resend    https://resend.com/docs/api-reference/emails/send-email
 *   - Amazon SES v2 `SendEmail`
 *               https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { formatIssues } from "@/lib/env";
import { assertHeaderSafe, formatAddress, type OutboundEmail } from "@/lib/email/message";
import { signRequest, type SigV4Credentials } from "@/lib/email/sigv4";

export const EMAIL_PROVIDERS = ["file", "postmark", "resend", "ses"] as const;
export type EmailProviderName = (typeof EMAIL_PROVIDERS)[number];

export interface EmailProvider {
  readonly name: EmailProviderName;
  /** Whether a message handed to this provider actually leaves the machine. */
  readonly delivers: boolean;
  send(message: OutboundEmail): Promise<{ providerMessageId: string }>;
}

/** A provider refused the message. `retryable` separates "try later" from "this will never work". */
export class EmailSendError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "EmailSendError";
    this.retryable = retryable;
  }
}

const REQUEST_TIMEOUT_MS = 20_000;

/** 408, 429 and 5xx are worth another attempt; everything else is a message the provider will never take. */
const isRetryableStatus = (status: number): boolean => status === 408 || status === 429 || status >= 500;

// -----------------------------------------------------------------------------
// Configuration
// -----------------------------------------------------------------------------

const configSchema = z.object({
  EMAIL_PROVIDER: z.enum(EMAIL_PROVIDERS).default("file"),
  /** Envelope sender. Must be an address the provider has verified, or everything is rejected. */
  EMAIL_FROM_ADDRESS: z.email(),
  EMAIL_FROM_NAME: z.string().trim().min(1).optional(),
  EMAIL_REPLY_TO: z.email().optional(),
  /** Where `file` writes. Relative paths resolve against the working directory. */
  EMAIL_OUTBOX_DIR: z.string().trim().min(1).default("outbox"),
  /** The provider's DKIM selector for this domain, from their console. Needed to verify DKIM. */
  EMAIL_DKIM_SELECTOR: z.string().trim().min(1).optional(),
  /** Where aggregate DMARC reports go. Without it the policy is published blind. */
  DMARC_REPORT_EMAIL: z.email().optional(),
  /**
   * Send even though SPF, DKIM or DMARC do not check out. A string, not a flag, because the only
   * honest reason is one somebody is prepared to write down.
   */
  EMAIL_SKIP_DNS_CHECK_REASON: z.string().trim().min(10).optional(),

  POSTMARK_SERVER_TOKEN: z.string().trim().min(1).optional(),
  POSTMARK_MESSAGE_STREAM: z.string().trim().min(1).default("outbound"),
  RESEND_API_KEY: z.string().trim().min(1).optional(),

  AWS_REGION: z.string().trim().min(1).optional(),
  AWS_ACCESS_KEY_ID: z.string().trim().min(1).optional(),
  AWS_SECRET_ACCESS_KEY: z.string().trim().min(1).optional(),
  AWS_SESSION_TOKEN: z.string().trim().min(1).optional(),
  SES_CONFIGURATION_SET: z.string().trim().min(1).optional(),
});

export type EmailConfig = z.infer<typeof configSchema> & { from: string };

/**
 * Read and validate the sending configuration.
 *
 * A provider that is named but not configured is an error here rather than a failure on the first
 * message: discovering that `RESEND_API_KEY` is missing after the gate has passed and the ledger row
 * is written means a `failed` delivery for a reason that has nothing to do with the recipient.
 */
export function loadEmailConfig(source: Readonly<Record<string, string | undefined>> = process.env): EmailConfig {
  const parsed = configSchema.safeParse(source);
  if (!parsed.success) {
    throw new Error(`Invalid email configuration:\n${formatIssues(parsed.error)}`);
  }
  const config = parsed.data;

  const missing: string[] = [];
  if (config.EMAIL_PROVIDER === "postmark" && config.POSTMARK_SERVER_TOKEN === undefined) {
    missing.push("POSTMARK_SERVER_TOKEN");
  }
  if (config.EMAIL_PROVIDER === "resend" && config.RESEND_API_KEY === undefined) missing.push("RESEND_API_KEY");
  if (config.EMAIL_PROVIDER === "ses") {
    for (const key of ["AWS_REGION", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"] as const) {
      if (config[key] === undefined) missing.push(key);
    }
  }
  if (missing.length > 0) {
    throw new Error(`EMAIL_PROVIDER=${config.EMAIL_PROVIDER} needs ${missing.join(", ")}, which ${missing.length === 1 ? "is" : "are"} not set.`);
  }

  return { ...config, from: formatAddress(config.EMAIL_FROM_ADDRESS, config.EMAIL_FROM_NAME ?? null) };
}

/** Whether sending is configured at all, without throwing when it is not. */
export function isEmailConfigured(source: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return (source.EMAIL_FROM_ADDRESS ?? "").trim() !== "";
}

// -----------------------------------------------------------------------------
// file — writes a .eml and sends nothing
// -----------------------------------------------------------------------------

/** RFC 5322 date, e.g. `Fri, 23 Oct 2026 09:41:02 +0000`. */
function rfc5322Date(now: Date): string {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    `${days[now.getUTCDay()]}, ${pad(now.getUTCDate())} ${months[now.getUTCMonth()]} ${now.getUTCFullYear()} ` +
    `${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())} +0000`
  );
}

export function renderEml(message: OutboundEmail, config: EmailConfig, now: Date): string {
  const headers: Array<[string, string]> = [
    ["From", config.from],
    ["To", formatAddress(message.to, message.toName)],
    ["Subject", message.subject],
    ["Date", rfc5322Date(now)],
    ["Message-ID", `<${message.idempotencyKey}@supplychainpulse.invalid>`],
    ["MIME-Version", "1.0"],
    ["Content-Type", 'text/plain; charset="utf-8"'],
    ["Content-Transfer-Encoding", "8bit"],
    ...Object.entries(message.headers),
  ];
  if (config.EMAIL_REPLY_TO !== undefined) headers.splice(1, 0, ["Reply-To", config.EMAIL_REPLY_TO]);

  for (const [name, value] of headers) assertHeaderSafe(name, value);
  return `${headers.map(([name, value]) => `${name}: ${value}`).join("\r\n")}\r\n\r\n${message.text.replace(/\r?\n/g, "\r\n")}`;
}

class FileProvider implements EmailProvider {
  readonly name = "file" as const;
  readonly delivers = false;
  constructor(
    private readonly config: EmailConfig,
    private readonly clock: () => Date,
  ) {}

  async send(message: OutboundEmail): Promise<{ providerMessageId: string }> {
    const directory = path.resolve(this.config.EMAIL_OUTBOX_DIR);
    await mkdir(directory, { recursive: true });
    // The idempotency key reads `channel:uuid:attempt`, and a colon is not a legal filename
    // character on Windows — the open fails with ENOENT rather than anything that names the cause.
    const file = path.join(directory, `${message.idempotencyKey.replace(/[^A-Za-z0-9._-]/g, "_")}.eml`);
    await writeFile(file, renderEml(message, this.config, this.clock()), "utf8");
    return { providerMessageId: `file:${file}` };
  }
}

// -----------------------------------------------------------------------------
// Shared HTTP plumbing
// -----------------------------------------------------------------------------

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: string,
  provider: EmailProviderName,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (cause) {
    // A network failure says nothing about whether the provider accepted it, so this is retryable —
    // and the idempotency key is what makes retrying safe.
    throw new EmailSendError(`${provider}: ${cause instanceof Error ? cause.message : String(cause)}`, true);
  }

  const text = await response.text();
  if (!response.ok) {
    // The body can echo configuration back; it never contains the key, which travels in a header.
    throw new EmailSendError(
      `${provider} returned ${response.status}: ${text.slice(0, 400)}`,
      isRetryableStatus(response.status),
    );
  }
  try {
    return text === "" ? {} : JSON.parse(text);
  } catch {
    throw new EmailSendError(`${provider} returned ${response.status} with a body that is not JSON`, false);
  }
}

function requireMessageId(payload: unknown, field: string, provider: EmailProviderName): string {
  const value = (payload as Record<string, unknown> | null)?.[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw new EmailSendError(`${provider} accepted the message but returned no ${field}`, false);
  }
  return value;
}

// -----------------------------------------------------------------------------
// postmark
// -----------------------------------------------------------------------------

class PostmarkProvider implements EmailProvider {
  readonly name = "postmark" as const;
  readonly delivers = true;
  constructor(private readonly config: EmailConfig) {}

  async send(message: OutboundEmail): Promise<{ providerMessageId: string }> {
    const payload = await postJson(
      "https://api.postmarkapp.com/email",
      {
        accept: "application/json",
        "X-Postmark-Server-Token": this.config.POSTMARK_SERVER_TOKEN as string,
      },
      JSON.stringify({
        From: this.config.from,
        To: formatAddress(message.to, message.toName),
        ReplyTo: this.config.EMAIL_REPLY_TO,
        Subject: message.subject,
        TextBody: message.text,
        MessageStream: this.config.POSTMARK_MESSAGE_STREAM,
        // Postmark takes custom headers as a list of name/value pairs, not an object.
        Headers: Object.entries(message.headers).map(([Name, Value]) => ({ Name, Value })),
        TrackOpens: false,
        TrackLinks: "None",
      }),
      this.name,
    );
    return { providerMessageId: requireMessageId(payload, "MessageID", this.name) };
  }
}

// -----------------------------------------------------------------------------
// resend
// -----------------------------------------------------------------------------

class ResendProvider implements EmailProvider {
  readonly name = "resend" as const;
  readonly delivers = true;
  constructor(private readonly config: EmailConfig) {}

  async send(message: OutboundEmail): Promise<{ providerMessageId: string }> {
    const payload = await postJson(
      "https://api.resend.com/emails",
      {
        authorization: `Bearer ${this.config.RESEND_API_KEY as string}`,
        // Resend deduplicates on this, so a retry after a lost response does not send twice.
        "Idempotency-Key": message.idempotencyKey,
      },
      JSON.stringify({
        from: this.config.from,
        to: [formatAddress(message.to, message.toName)],
        reply_to: this.config.EMAIL_REPLY_TO,
        subject: message.subject,
        text: message.text,
        headers: message.headers,
      }),
      this.name,
    );
    return { providerMessageId: requireMessageId(payload, "id", this.name) };
  }
}

// -----------------------------------------------------------------------------
// ses
// -----------------------------------------------------------------------------

class SesProvider implements EmailProvider {
  readonly name = "ses" as const;
  readonly delivers = true;
  constructor(
    private readonly config: EmailConfig,
    private readonly clock: () => Date,
  ) {}

  async send(message: OutboundEmail): Promise<{ providerMessageId: string }> {
    const region = this.config.AWS_REGION as string;
    const host = `email.${region}.amazonaws.com`;
    const requestPath = "/v2/email/outbound-emails";

    const body = JSON.stringify({
      FromEmailAddress: this.config.from,
      Destination: { ToAddresses: [formatAddress(message.to, message.toName)] },
      ReplyToAddresses: this.config.EMAIL_REPLY_TO === undefined ? undefined : [this.config.EMAIL_REPLY_TO],
      ConfigurationSetName: this.config.SES_CONFIGURATION_SET,
      Content: {
        Simple: {
          Subject: { Data: message.subject, Charset: "UTF-8" },
          Body: { Text: { Data: message.text, Charset: "UTF-8" } },
          // SESv2 is the only one of the three that takes List-Unsubscribe as structured headers.
          Headers: Object.entries(message.headers).map(([Name, Value]) => ({ Name, Value })),
        },
      },
    });

    const credentials: SigV4Credentials = {
      accessKeyId: this.config.AWS_ACCESS_KEY_ID as string,
      secretAccessKey: this.config.AWS_SECRET_ACCESS_KEY as string,
      sessionToken: this.config.AWS_SESSION_TOKEN ?? null,
    };
    const headers = signRequest(
      {
        method: "POST",
        host,
        path: requestPath,
        region,
        service: "ses",
        body,
        headers: { "content-type": "application/json" },
        now: this.clock(),
      },
      credentials,
    );

    const payload = await postJson(`https://${host}${requestPath}`, headers, body, this.name);
    return { providerMessageId: requireMessageId(payload, "MessageId", this.name) };
  }
}

// -----------------------------------------------------------------------------

export function createEmailProvider(config: EmailConfig, clock: () => Date = () => new Date()): EmailProvider {
  switch (config.EMAIL_PROVIDER) {
    case "file":
      return new FileProvider(config, clock);
    case "postmark":
      return new PostmarkProvider(config);
    case "resend":
      return new ResendProvider(config);
    case "ses":
      return new SesProvider(config, clock);
  }
}
