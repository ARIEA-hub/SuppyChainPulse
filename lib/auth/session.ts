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

/**
 * What a signed-in person is allowed to do.
 *
 * Capabilities rather than a rank, because the authority this system grants is not a ladder: the
 * person who clears a sanctions review and the person who approves a matching threshold are
 * different jobs, and neither implies the other. A risk reviewer has no business moving the
 * threshold that decides who gets contacted, and an approver has no business reading bank details.
 */
export type Capability =
  /** See the operations readout. Every signed-in profile has this. */
  | "view"
  /** Record counterparties, their identifiers and their places. */
  | "enter_data"
  /** Run denied-party screening across the book. */
  | "run_screening"
  /** Clear a screening review — an accountable judgement about a named party. */
  | "clear_review"
  /** Read a full statutory number back. Audited every time. */
  | "reveal_identifier"
  /** Promote or reject a calibration, which changes who gets contacted. */
  | "approve_calibration"
  /** Approve an intimation for dispatch. */
  | "approve_intimation"
  /** Assess a requirement against the supplier base. */
  | "source_requirement";

export type Role = "viewer" | "data_entry" | "risk" | "approver" | "admin";

/**
 * Role to capability. Deliberately explicit rather than inherited: reading this table is how
 * somebody checks what a profile can do, and an inheritance chain hides exactly that.
 */
export const ROLE_CAPABILITIES: Record<Role, readonly Capability[]> = {
  viewer: ["view"],
  data_entry: ["view", "enter_data", "source_requirement"],
  risk: ["view", "run_screening", "clear_review", "reveal_identifier"],
  approver: ["view", "approve_calibration", "approve_intimation", "source_requirement"],
  admin: [
    "view",
    "enter_data",
    "run_screening",
    "clear_review",
    "reveal_identifier",
    "approve_calibration",
    "approve_intimation",
    "source_requirement",
  ],
};

export const ROLES = Object.keys(ROLE_CAPABILITIES) as Role[];

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as string[]).includes(value);
}

export interface Operator {
  name: string;
  role: Role;
}

export function can(operator: Operator, capability: Capability): boolean {
  return ROLE_CAPABILITIES[operator.role].includes(capability);
}

export type SessionResult =
  | { ok: true; operator: Operator }
  | { ok: false; reason: "absent" | "malformed" | "bad-signature" | "expired" | "not-configured" };

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export interface ConfiguredOperator {
  name: string;
  role: Role;
  token: string;
}

/**
 * Parse `OPERATOR_TOKENS`: `Amit:admin=sometoken,Risk Ops:risk=anothertoken`.
 *
 * A short token is rejected outright rather than accepted weakly — a four-character token on an
 * endpoint that can clear a sanctions review is not a smaller version of security, it is none.
 *
 * An entry with no role (`Name=token`, the format before roles existed) is accepted as a **viewer**.
 * That keeps an existing deployment signing in rather than locking everybody out, while granting
 * nothing dangerous — the fail-closed reading of an ambiguous configuration. An unrecognised role
 * is dropped entirely, because guessing what somebody meant by a typo'd privilege level is the one
 * place a helpful default does real harm.
 */
export function parseOperators(raw: string | undefined): Map<string, ConfiguredOperator> {
  const operators = new Map<string, ConfiguredOperator>();
  if (!raw) return operators;

  for (const entry of raw.split(",")) {
    const separator = entry.indexOf("=");
    if (separator === -1) continue;
    const identity = entry.slice(0, separator).trim();
    const token = entry.slice(separator + 1).trim();
    if (token.length < MIN_TOKEN_LENGTH) continue;

    const roleSeparator = identity.lastIndexOf(":");
    const name = roleSeparator === -1 ? identity : identity.slice(0, roleSeparator).trim();
    const rawRole = roleSeparator === -1 ? "viewer" : identity.slice(roleSeparator + 1).trim();
    if (name === "") continue;
    if (!isRole(rawRole)) continue;

    operators.set(name, { name, role: rawRole, token });
  }
  return operators;
}

export interface AuthConfig {
  operators: Map<string, ConfiguredOperator>;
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
  for (const [, configured] of config.operators) {
    if (constantTimeEquals(token, configured.token)) found = { name: configured.name, role: configured.role };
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
  const configured = config.operators.get(name);
  if (configured === undefined) return { ok: false, reason: "bad-signature" };

  // The role comes from the configuration, never from the cookie, so demoting somebody takes effect
  // on their next request rather than when their session happens to expire.
  return { ok: true, operator: { name, role: configured.role } };
}

/**
 * Cookie attributes. `secure` is dropped on localhost so development over http still works, but never
 * when sign-in is required: a deployment sits behind a proxy, where the URL the server sees is not
 * the one the browser used, so the cookie must not depend on it.
 */
export function sessionCookieOptions(
  requestUrl: string,
  env: Record<string, string | undefined> = process.env,
): {
  httpOnly: true;
  sameSite: "strict";
  secure: boolean;
  path: string;
  maxAge: number;
} {
  let secure = true;
  if (env.REQUIRE_SIGN_IN === "1") return { httpOnly: true, sameSite: "strict", secure, path: "/", maxAge: SESSION_TTL_SECONDS };
  try {
    const { hostname, protocol } = new URL(requestUrl);
    secure = protocol === "https:" || !(hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]");
  } catch {
    secure = true;
  }
  return { httpOnly: true, sameSite: "strict", secure, path: "/", maxAge: SESSION_TTL_SECONDS };
}
