/**
 * What an error may say to the person who triggered it.
 *
 * Several routes put `error.message` into a redirect URL or a JSON body. That is right for a message
 * we wrote ("That candidate was already promoted") and wrong for one a driver wrote: a unique
 * violation quotes the offending key values, a connection failure quotes a host and port, a syntax
 * error quotes SQL. URLs end up in history, referrers and proxy logs, so the unwritten messages stay
 * in our log and the person is told something plain.
 *
 * Database exceptions we raise on purpose (SQLSTATE P0001 from a trigger, 23514 from a check) carry
 * messages written for people and pass through; every other database or network error does not.
 */
const GENERIC = "That did not work. The details are in the server log.";
const MAX_LENGTH = 300;

/** Raised by our own triggers and check constraints, with text written to be read. */
const AUTHORED_SQLSTATES = new Set(["P0001", "23514"]);

export function publicReason(error: unknown, fallback: string = GENERIC): string {
  if (!(error instanceof Error)) return fallback;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string") {
    const isSqlState = /^[0-9A-Z]{5}$/.test(code);
    const isNetwork = /^E[A-Z]+$/.test(code);
    if ((isSqlState && !AUTHORED_SQLSTATES.has(code)) || isNetwork) return fallback;
  }
  const message = error.message.trim();
  return message === "" ? fallback : message.slice(0, MAX_LENGTH);
}
