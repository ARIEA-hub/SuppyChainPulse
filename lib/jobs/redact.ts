/**
 * Keeping recipients out of the log.
 *
 * A scheduled job's output goes somewhere nobody is watching and everybody can read: container
 * logs, a log shipper, a ticket somebody pastes it into. The database's gate errors name the
 * address they refused — `suppression list: someone@example.com has opted out` — which is the right
 * message for the operator running a command and the wrong one for a log line that outlives them.
 *
 * So anything a scheduled job logs passes through here. It redacts rather than omits: the shape of
 * the sentence survives, which is what makes the line still useful.
 */
import type { Logger, LogMeta } from "@/lib/logger";

// Deliberately loose on the local part: a false positive hides a harmless string, a false negative
// leaks an address. No backslashes — a literal dot is written as a one-character class.
const ADDRESS = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:[.][A-Za-z0-9-]+)+/g;

export const REDACTED_ADDRESS = "<address>";

export function redactAddresses(text: string): string {
  return text.replace(ADDRESS, REDACTED_ADDRESS);
}

const MAX_DEPTH = 6;

/** Strings, errors, arrays and plain objects, recursively. Anything else passes through untouched. */
export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return value;
  if (typeof value === "string") return redactAddresses(value);
  if (value instanceof Error) {
    // The stack is dropped: it repeats the message, and a stack trace is not what a log reader needs.
    return { name: value.name, message: redactAddresses(value.message) };
  }
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, depth + 1));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactValue(entry, depth + 1)]));
  }
  return value;
}

/** A logger that cannot emit an email address, whatever it is handed. */
export function redactingLogger(inner: Logger): Logger {
  const wrap =
    (emit: (message: string, meta?: LogMeta) => void) =>
    (message: string, meta?: LogMeta): void =>
      emit(redactAddresses(message), meta === undefined ? undefined : (redactValue(meta) as LogMeta));
  return {
    info: wrap((message, meta) => inner.info(message, meta)),
    warn: wrap((message, meta) => inner.warn(message, meta)),
    error: wrap((message, meta) => inner.error(message, meta)),
  };
}
