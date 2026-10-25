/**
 * Turning what is stored into what is sent.
 *
 * The two queues store their text differently and neither stores a message. A match's
 * `generated_copy` is the model's output with the compliance footer already appended — one string
 * beginning `Subject: ...`. An intimation stores `subject` and `body` as separate columns and has no
 * footer at all, because at drafting time nobody knew which address it would go to and the footer
 * carries that address's unsubscribe token.
 *
 * So the footer is appended here, at send time, for both. That is also the only correct moment: a
 * token is per address, and the address can change between drafting and sending.
 *
 * Everything is plain text. No HTML part is produced, deliberately — an HTML message invites a
 * tracking pixel, and a plain-text one renders identically in every client and cannot silently
 * report who opened it.
 */
import { composeOutreachMessage, type OutreachSender } from "@/lib/outreach/compliance";

export interface OutboundEmail {
  /** Normalised recipient address. */
  to: string;
  /** Display name, when one is known. Absent rather than guessed. */
  toName: string | null;
  subject: string;
  /** The complete body, footer included. */
  text: string;
  /** `List-Unsubscribe` and friends; providers pass these through to the wire. */
  headers: Record<string, string>;
  /** Stable across retries of the same attempt, so a provider can deduplicate a lost response. */
  idempotencyKey: string;
}

export class MessageFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MessageFormatError";
  }
}

const SUBJECT_LINE = /^subject:[ \t]*(.*)$/i;

/**
 * Split stored copy of the form `Subject: ...`, blank line, body.
 *
 * A missing or empty subject line is an error rather than a default, because a message that goes out
 * with a subject this code invented is a message nobody wrote.
 */
export function splitCopy(copy: string): { subject: string; body: string } {
  const normalized = copy.replace(/\r\n/g, "\n");
  const firstBreak = normalized.indexOf("\n");
  const firstLine = firstBreak === -1 ? normalized : normalized.slice(0, firstBreak);

  const match = SUBJECT_LINE.exec(firstLine.trim());
  if (match === null) {
    throw new MessageFormatError('Copy does not begin with a "Subject:" line, so it has no subject to send under.');
  }
  const subject = match[1].trim();
  if (subject === "") {
    throw new MessageFormatError('Copy has an empty "Subject:" line.');
  }

  const body = firstBreak === -1 ? "" : normalized.slice(firstBreak + 1).replace(/^\n+/, "");
  if (body.trim() === "") {
    throw new MessageFormatError("Copy has a subject but no body.");
  }
  return { subject, body };
}

/** An intimation's own subject and body, with the footer appended for this recipient's token. */
export function renderIntimation(
  intimation: { subject: string; body: string },
  sender: OutreachSender,
  token: string,
): { subject: string; body: string } {
  const subject = intimation.subject.trim();
  if (subject === "") throw new MessageFormatError("Intimation has no subject.");
  if (intimation.body.trim() === "") throw new MessageFormatError("Intimation has no body.");
  return { subject, body: composeOutreachMessage(intimation.body, sender, token) };
}

/**
 * A queued match's copy, split and with the footer already in it.
 *
 * The footer is verified rather than appended: the matcher composed it when the row was queued, and
 * the database has refused the row ever since if the token went missing. Appending a second one
 * would mean two unsubscribe links in one message.
 */
export function renderQueuedMatch(copy: string, token: string): { subject: string; body: string } {
  const { subject, body } = splitCopy(copy);
  if (!body.includes(token)) {
    throw new MessageFormatError(
      "Queued copy does not contain its unsubscribe token. The row should not have reached this point; re-queue it.",
    );
  }
  return { subject, body };
}

const NEEDS_QUOTING = /[^A-Za-z0-9 !#$%&'*+\-/=?^_`{|}~.]/;

/** `Name <addr@example.com>`, with the name quoted when it needs it, or the bare address. */
export function formatAddress(address: string, name: string | null): string {
  const trimmed = name?.trim() ?? "";
  if (trimmed === "") return address;
  if (NEEDS_QUOTING.test(trimmed)) {
    return `"${trimmed.replace(/(["\\])/g, "\\$1")}" <${address}>`;
  }
  return `${trimmed} <${address}>`;
}

/**
 * Headers no provider should be trusted to set for us, and a header value can never contain a line
 * break — a CRLF in a subject or a display name is header injection, and the rest of the message
 * would be whatever the attacker wrote.
 */
export function assertHeaderSafe(what: string, value: string): void {
  if (/[\r\n]/.test(value)) {
    throw new MessageFormatError(`${what} contains a line break, which would inject a header.`);
  }
}
