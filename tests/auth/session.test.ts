/**
 * Operator sessions. Pure crypto and parsing, so no database and no server.
 *
 * The properties worth pinning are the ones whose failure is silent: a forged cookie that verifies,
 * an expired one that still works, a removed operator who keeps access, and — the quiet one —
 * controls becoming available when nothing is configured.
 */
import { describe, expect, it } from "vitest";
import {
  can,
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
  operators: new Map([["Amit", { name: "Amit", role: "admin" as const, token: TOKEN }]]),
  secret: SECRET,
  ...overrides,
});

describe("parseOperators", () => {
  it("reads name, role and token, including names with spaces", () => {
    const operators = parseOperators(`Amit:admin=${TOKEN},Risk Ops:risk=${"c".repeat(20)}`);

    expect([...operators.keys()]).toEqual(["Amit", "Risk Ops"]);
    expect(operators.get("Amit")).toMatchObject({ name: "Amit", role: "admin", token: TOKEN });
    expect(operators.get("Risk Ops")?.role).toBe("risk");
  });

  it("treats a role-less entry as a viewer, the least it could mean", () => {
    // The format before roles existed. Keeping sign-in working beats locking everyone out, and
    // viewer grants nothing dangerous.
    expect(parseOperators(`Amit=${TOKEN}`).get("Amit")?.role).toBe("viewer");
  });

  it("drops an entry whose role is not recognised rather than guessing", () => {
    // Guessing what somebody meant by a typo'd privilege level is where a helpful default harms.
    expect(parseOperators(`Amit:superuser=${TOKEN}`).size).toBe(0);
  });

  it("drops a token too short to be worth anything", () => {
    // A short token on an endpoint that can clear a sanctions review is not weak security, it is none.
    expect(parseOperators("Amit:admin=short").size).toBe(0);
  });

  it("is empty for unset or malformed configuration", () => {
    expect(parseOperators(undefined).size).toBe(0);
    expect(parseOperators("no-equals-sign").size).toBe(0);
    expect(parseOperators(`:admin=${TOKEN}`).size).toBe(0);
  });
});

describe("configuration gate", () => {
  it("treats a missing secret or no operators as not configured", () => {
    expect(isAuthConfigured(config())).toBe(true);
    expect(isAuthConfigured(config({ secret: null }))).toBe(false);
    expect(isAuthConfigured(config({ operators: new Map() }))).toBe(false);
  });

  it("rejects a secret too short to sign with", () => {
    expect(loadAuthConfig({ OPERATOR_SESSION_SECRET: "tooshort", OPERATOR_TOKENS: `Amit:admin=${TOKEN}` }).secret).toBeNull();
  });

  it("refuses to read a session at all when unconfigured, rather than failing open", () => {
    const unconfigured = config({ secret: null });

    expect(readSession("anything", unconfigured, NOW)).toEqual({ ok: false, reason: "not-configured" });
  });
});

describe("operatorForToken", () => {
  it("finds the operator whose token matches", () => {
    expect(operatorForToken(config(), TOKEN)).toEqual({ name: "Amit", role: "admin" });
  });

  it("returns null for a wrong token", () => {
    expect(operatorForToken(config(), "d".repeat(32))).toBeNull();
    expect(operatorForToken(config(), "")).toBeNull();
  });
});

describe("issue and read", () => {
  it("round-trips the operator's name", () => {
    const cookie = issueSession({ name: "Amit", role: "admin" }, config(), NOW);

    expect(readSession(cookie, config(), NOW)).toEqual({ ok: true, operator: { name: "Amit", role: "admin" } });
  });

  it("expires", () => {
    const cookie = issueSession({ name: "Amit", role: "admin" }, config(), NOW);

    const justInside = NOW + (SESSION_TTL_SECONDS - 60) * 1000;
    const after = NOW + (SESSION_TTL_SECONDS + 60) * 1000;
    expect(readSession(cookie, config(), justInside).ok).toBe(true);
    expect(readSession(cookie, config(), after)).toEqual({ ok: false, reason: "expired" });
  });

  it("rejects a cookie signed with a different secret", () => {
    const cookie = issueSession({ name: "Amit", role: "admin" }, config({ secret: "z".repeat(48) }), NOW);

    expect(readSession(cookie, config(), NOW)).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("rejects a tampered name even when the rest is intact", () => {
    const cookie = issueSession({ name: "Amit", role: "admin" }, config(), NOW);
    const [, expiry, signature] = cookie.split(".");
    const forged = `${Buffer.from("Someone Else", "utf8").toString("base64url")}.${expiry}.${signature}`;

    expect(readSession(forged, config(), NOW)).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("rejects a tampered expiry", () => {
    const cookie = issueSession({ name: "Amit", role: "admin" }, config(), NOW);
    const [name, , signature] = cookie.split(".");
    const forged = `${name}.${Math.floor(NOW / 1000) + 10 * 365 * 24 * 3600}.${signature}`;

    expect(readSession(forged, config(), NOW)).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("drops a session the moment its operator is removed from the configuration", () => {
    const cookie = issueSession({ name: "Amit", role: "admin" }, config(), NOW);

    const afterRemoval = config({ operators: new Map([["Someone Else", { name: "Someone Else", role: "admin" as const, token: TOKEN }]]) });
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

  it("is always secure when sign-in is required, whatever address the proxy shows the server", () => {
    const deployed = { REQUIRE_SIGN_IN: "1" };
    expect(sessionCookieOptions("http://localhost/login", deployed).secure).toBe(true);
    expect(sessionCookieOptions("http://0.0.0.0:3000/login", deployed).secure).toBe(true);
    expect(sessionCookieOptions("http://localhost:3000/login", {}).secure).toBe(false);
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

describe("capabilities", () => {
  it("gives every signed-in profile the readout and nothing else by default", () => {
    expect(can({ name: "V", role: "viewer" }, "view")).toBe(true);
    for (const capability of ["enter_data", "run_screening", "clear_review", "reveal_identifier", "approve_calibration"] as const) {
      expect(can({ name: "V", role: "viewer" }, capability), capability).toBe(false);
    }
  });

  it("separates risk work from threshold approval, because they are different jobs", () => {
    const risk = { name: "R", role: "risk" as const };
    const approver = { name: "A", role: "approver" as const };

    expect(can(risk, "clear_review")).toBe(true);
    // A risk reviewer has no business moving the threshold that decides who gets contacted.
    expect(can(risk, "approve_calibration")).toBe(false);

    expect(can(approver, "approve_calibration")).toBe(true);
    // And an approver has no business reading bank details.
    expect(can(approver, "reveal_identifier")).toBe(false);
  });

  it("lets data entry record counterparties without granting any approval", () => {
    const entry = { name: "D", role: "data_entry" as const };

    expect(can(entry, "enter_data")).toBe(true);
    expect(can(entry, "approve_intimation")).toBe(false);
    expect(can(entry, "clear_review")).toBe(false);
  });

  it("gives admin everything, and that is the only role that has everything", () => {
    const every = ["view", "enter_data", "run_screening", "clear_review", "reveal_identifier", "approve_calibration", "approve_intimation", "source_requirement"] as const;
    for (const capability of every) {
      expect(can({ name: "Root", role: "admin" }, capability), capability).toBe(true);
    }
    for (const role of ["viewer", "data_entry", "risk", "approver"] as const) {
      expect(every.every((capability) => can({ name: "x", role }, capability)), role).toBe(false);
    }
  });
});
