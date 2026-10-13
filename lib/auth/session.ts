/**
 * Operator sessions.
 *
 * This exists for one reason: the decisions this system records are only worth recording if they
 * carry a name. `approve_calibration` refuses an unnamed approver and `recordManualScreening`
 * refuses a decision without a named decider, so a control surface without identity could not use
 * them honestly — it would have to invent an attribution, which is worse than having no button.
 *
 * Deliberately small, and deliberately not a user-management system:
 *
 *   - Operators are configured, not registered. `OPERATOR_TOKENS` holds `Name=token` pairs, so
 *     adding or removing an operator is a deployment change with a review, not a self-service form.
 *     There is no signup, no password reset and no account enumeration surface, because there are
 *     no accounts in the usual sense.
 *   - The session is an HMAC-signed cookie, not a database row. Nothing to expire-sweep, and no
 *     session store to leak; the cost is that revoking one session early means rotating the secret.
 *   - Tokens and the secret are compared in constant time and never logged.
 *
 * What this is NOT: multi-tenant auth, SSO, or anything suitable for end users. It is a lock on an
 * internal console that performs accountable acts. If this ever faces customers, replace it.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "scp_operator";
/** Long enough for a working day, short enough that a forgotten laptop expires. */
export const SESSION_TTL_SECONDS = 12 * 60 * 60;
const MIN_SECRET_LENGTH = 32;
const MIN_TOKEN_LENGTH = 16;

export interface Operator {
  name: string;
}

export type SessionResult =
  | { ok: true; operator: Operator }
  | { ok: false; reason: "absent" | "malformed" | "bad-signature" | "expired" | "not-configured" };

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Parse `OPERATOR_TOKENS`: `Amit=sometoken,Risk Ops=anothertoken`.
 *
 * A short token is rejected outright rather than accepted weakly — a four-character token on an
 * endpoint that can clear a sanctions review is not a smaller version of security, it is none.
 */
export function parseOperators(raw: string | undefined): Map<string, string> {
  const operators = new Map<string, string>();
  if (!raw) return operators;
  for (const entry of raw.split(",")) {
    const separator = entry.indexOf("=");
    if (separator === -1) continue;
    const name = entry.slice(0, separator).trim();
    const token = entry.slice(separator + 1).trim();
    if (name === "" || token.length < MIN_TOKEN_LENGTH) continue;
    operators.set(name, token);
  }
  return operators;
}

export interface AuthConfig {
  operators: Map<string, string>;
  secret: string | null;
}

export function loadAuthConfig(env: Record<string, string | undefined> = process.env): AuthConfig {
  const secret = env.OPERATOR_SESSION_SECRET?.trim();
  return {
    operators: parseOperators(env.OPERATOR_TOKENS),
    secret: secret !== undefined && secret.length >= MIN_SECRET_LENGTH ? secret : null,
  };
}

/** True when controls may be offered at all. Unconfigured means read-only, never open. */
export function isAuthConfigured(config: AuthConfig): boolean {
  return config.secret !== null && config.operators.size > 0;
}

/** Which operator does this token belong to? Every candidate is compared, so timing says nothing. */
export function operatorForToken(config: AuthConfig, token: string): Operator | null {
  let found: Operator | null = null;
  for (const [name, expected] of config.operators) {
    if (constantTimeEquals(token, expected)) found = { name };
  }
  return found;
}

function sign(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

/** `<base64url(name)>.<expiry>.<signature>` — opaque to the browser, verifiable without state. */
export function issueSession(operator: Operator, config: AuthConfig, now: number = Date.now()): string {
  if (config.secret === null) throw new Error("cannot issue a session without OPERATOR_SESSION_SECRET");
  const expiresAt = Math.floor(now / 1000) + SESSION_TTL_SECONDS;
  const payload = `${Buffer.from(operator.name, "utf8").toString("base64url")}.${expiresAt}`;
  return `${payload}.${sign(payload, config.secret)}`;
}

export function readSession(cookie: string | undefined, config: AuthConfig, now: number = Date.now()): SessionResult {
  if (config.secret === null || config.operators.size === 0) return { ok: false, reason: "not-configured" };
  if (!cookie) return { ok: false, reason: "absent" };

  const parts = cookie.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed" };
  const [encodedName, expiry, signature] = parts;

  if (!constantTimeEquals(signature, sign(`${encodedName}.${expiry}`, config.secret))) {
    return { ok: false, reason: "bad-signature" };
  }

  const expiresAt = Number(expiry);
  if (!Number.isFinite(expiresAt) || expiresAt * 1000 <= now) return { ok: false, reason: "expired" };

  const name = Buffer.from(encodedName, "base64url").toString("utf8");
  // An operator removed from the configuration loses their session immediately, signature or not.
  if (!config.operators.has(name)) return { ok: false, reason: "bad-signature" };

  return { ok: true, operator: { name } };
}

/** Cookie attributes. `secure` is dropped on localhost so development over http still works. */
export function sessionCookieOptions(requestUrl: string): {
  httpOnly: true;
  sameSite: "strict";
  secure: boolean;
  path: string;
  maxAge: number;
} {
  let secure = true;
  try {
    const { hostname, protocol } = new URL(requestUrl);
    secure = protocol === "https:" || !(hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]");
  } catch {
    secure = true;
  }
  return { httpOnly: true, sameSite: "strict", secure, path: "/", maxAge: SESSION_TTL_SECONDS };
}
