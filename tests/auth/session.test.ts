/**
 * Operator sessions. Pure crypto and parsing, so no database and no server.
 *
 * The properties worth pinning are the ones whose failure is silent: a forged cookie that verifies,
 * an expired one that still works, a removed operator who keeps access, and — the quiet one —
 * controls becoming available when nothing is configured.
 */
import { describe, expect, it } from "vitest";
import {
  isAuthConfigured,
  issueSession,
  loadAuthConfig,
  operatorForToken,
  parseOperators,
  readSession,
  sessionCookieOptions,
  SESSION_TTL_SECONDS,
  type AuthConfig,
} from "@/lib/auth/session";

const SECRET = "a".repeat(48);
const TOKEN = "b".repeat(32);
const NOW = Date.UTC(2026, 9, 13, 12, 0, 0);

const config = (overrides: Partial<AuthConfig> = {}): AuthConfig => ({
  operators: new Map([["Amit", TOKEN]]),
  secret: SECRET,
  ...overrides,
});

describe("parseOperators", () => {
  it("reads name and token pairs, including names with spaces", () => {
    const operators = parseOperators(`Amit=${TOKEN},Risk Ops=${"c".repeat(20)}`);

    expect([...operators.keys()]).toEqual(["Amit", "Risk Ops"]);
    expect(operators.get("Amit")).toBe(TOKEN);
  });

  it("drops a token too short to be worth anything", () => {
    // A short token on an endpoint that can clear a sanctions review is not weak security, it is none.
    expect(parseOperators("Amit=short").size).toBe(0);
  });

  it("is empty for unset or malformed configuration", () => {
    expect(parseOperators(undefined).size).toBe(0);
    expect(parseOperators("no-equals-sign").size).toBe(0);
    expect(parseOperators(`=${TOKEN}`).size).toBe(0);
  });
});

describe("configuration gate", () => {
  it("treats a missing secret or no operators as not configured", () => {
    expect(isAuthConfigured(config())).toBe(true);
    expect(isAuthConfigured(config({ secret: null }))).toBe(false);
    expect(isAuthConfigured(config({ operators: new Map() }))).toBe(false);
  });

  it("rejects a secret too short to sign with", () => {
    expect(loadAuthConfig({ OPERATOR_SESSION_SECRET: "tooshort", OPERATOR_TOKENS: `Amit=${TOKEN}` }).secret).toBeNull();
  });

  it("refuses to read a session at all when unconfigured, rather than failing open", () => {
    const unconfigured = config({ secret: null });

    expect(readSession("anything", unconfigured, NOW)).toEqual({ ok: false, reason: "not-configured" });
  });
});

describe("operatorForToken", () => {
  it("finds the operator whose token matches", () => {
    expect(operatorForToken(config(), TOKEN)).toEqual({ name: "Amit" });
  });

  it("returns null for a wrong token", () => {
    expect(operatorForToken(config(), "d".repeat(32))).toBeNull();
    expect(operatorForToken(config(), "")).toBeNull();
  });
});

describe("issue and read", () => {
  it("round-trips the operator's name", () => {
    const cookie = issueSession({ name: "Amit" }, config(), NOW);

    expect(readSession(cookie, config(), NOW)).toEqual({ ok: true, operator: { name: "Amit" } });
  });

  it("expires", () => {
    const cookie = issueSession({ name: "Amit" }, config(), NOW);

    const justInside = NOW + (SESSION_TTL_SECONDS - 60) * 1000;
    const after = NOW + (SESSION_TTL_SECONDS + 60) * 1000;
    expect(readSession(cookie, config(), justInside).ok).toBe(true);
    expect(readSession(cookie, config(), after)).toEqual({ ok: false, reason: "expired" });
  });

  it("rejects a cookie signed with a different secret", () => {
    const cookie = issueSession({ name: "Amit" }, config({ secret: "z".repeat(48) }), NOW);

    expect(readSession(cookie, config(), NOW)).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("rejects a tampered name even when the rest is intact", () => {
    const cookie = issueSession({ name: "Amit" }, config(), NOW);
    const [, expiry, signature] = cookie.split(".");
    const forged = `${Buffer.from("Someone Else", "utf8").toString("base64url")}.${expiry}.${signature}`;

    expect(readSession(forged, config(), NOW)).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("rejects a tampered expiry", () => {
    const cookie = issueSession({ name: "Amit" }, config(), NOW);
    const [name, , signature] = cookie.split(".");
    const forged = `${name}.${Math.floor(NOW / 1000) + 10 * 365 * 24 * 3600}.${signature}`;

    expect(readSession(forged, config(), NOW)).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("drops a session the moment its operator is removed from the configuration", () => {
    const cookie = issueSession({ name: "Amit" }, config(), NOW);

    const afterRemoval = config({ operators: new Map([["Someone Else", TOKEN]]) });
    expect(readSession(cookie, afterRemoval, NOW)).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("handles absent and malformed cookies without throwing", () => {
    expect(readSession(undefined, config(), NOW)).toEqual({ ok: false, reason: "absent" });
    expect(readSession("", config(), NOW)).toEqual({ ok: false, reason: "absent" });
    expect(readSession("one.two", config(), NOW)).toEqual({ ok: false, reason: "malformed" });
    expect(readSession("a.b.c.d", config(), NOW)).toEqual({ ok: false, reason: "malformed" });
  });
});

describe("cookie options", () => {
  it("is httpOnly and strict everywhere", () => {
    const options = sessionCookieOptions("http://localhost:3000/login");

    expect(options.httpOnly).toBe(true);
    expect(options.sameSite).toBe("strict");
  });

  it("requires https off localhost, and allows http on it", () => {
    expect(sessionCookieOptions("http://localhost:3000/login").secure).toBe(false);
    expect(sessionCookieOptions("http://127.0.0.1:3000/login").secure).toBe(false);
    expect(sessionCookieOptions("https://app.example.com/login").secure).toBe(true);
    expect(sessionCookieOptions("http://app.example.com/login").secure).toBe(true);
    // Unparseable: assume the hostile case.
    expect(sessionCookieOptions("not a url").secure).toBe(true);
  });
});
