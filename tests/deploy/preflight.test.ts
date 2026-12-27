import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { preflight } from "@/lib/deploy/preflight";

const secret = () => randomBytes(32).toString("base64url");
const good = () => ({
  DOMAIN: "pulse.acme-fab.com",
  POSTGRES_PASSWORD: secret(),
  REDIS_PASSWORD: secret(),
  OPERATOR_SESSION_SECRET: secret(),
  OPERATOR_TOKENS: `Amit:admin=${secret()}`,
  IDENTIFIER_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  EMAIL_PROVIDER: "file",
  OPENAI_API_KEY: secret(),
  ANTHROPIC_API_KEY: secret(),
});
const blockers = (env: Record<string, string>) => preflight(env).filter((f) => f.level === "blocker").map((f) => f.setting);

describe("deployment preflight", () => {
  it("passes a complete configuration, saying that nothing will be sent", () => {
    expect(blockers(good())).toEqual([]);
    expect(preflight(good()).map((f) => f.setting)).toEqual(["EMAIL_PROVIDER"]);
  });

  it("blocks an empty configuration on every essential", () => {
    expect(new Set(blockers({}))).toEqual(
      new Set(["DOMAIN", "POSTGRES_PASSWORD", "REDIS_PASSWORD", "OPERATOR_SESSION_SECRET", "OPERATOR_TOKENS", "IDENTIFIER_ENCRYPTION_KEY"]),
    );
  });

  it.each([
    ["POSTGRES_PASSWORD", "postgres"],
    ["POSTGRES_PASSWORD", "changeme-changeme-changeme"],
    ["POSTGRES_PASSWORD", "has@sign-and:colon-in-it-123"],
    ["REDIS_PASSWORD", "redis"],
    ["REDIS_PASSWORD", "has@sign-and:colon-in-it-123"],
    ["OPERATOR_SESSION_SECRET", "short"],
    ["OPERATOR_TOKENS", "Amit:admin=letmein"],
    ["IDENTIFIER_ENCRYPTION_KEY", "bm90IDMyIGJ5dGVz"],
    ["DOMAIN", "https://pulse.acme-fab.com/"],
    ["OUTREACH_PUBLIC_BASE_URL", "http://pulse.acme-fab.com"],
    ["EMAIL_PROVIDER", "sendmail"],
  ])("blocks a bad %s", (setting, bad) => {
    expect(blockers({ ...good(), [setting]: bad })).toContain(setting);
  });

  it("blocks two operators sharing a token", () => {
    const token = secret();
    expect(blockers({ ...good(), OPERATOR_TOKENS: `A:admin=${token},B:viewer=${token}` })).toContain("OPERATOR_TOKENS");
  });

  it("blocks an entry the application would silently ignore", () => {
    expect(blockers({ ...good(), OPERATOR_TOKENS: `A:admin=${secret()},B:aprover=${secret()}` })).toContain("OPERATOR_TOKENS");
  });

  it("asks a real email provider for its key, a sender identity and a webhook secret", () => {
    const found = blockers({ ...good(), EMAIL_PROVIDER: "postmark" });
    expect(found).toEqual(expect.arrayContaining(["POSTMARK_SERVER_TOKEN", "EMAIL_FROM_ADDRESS", "OUTREACH_SENDER_POSTAL_ADDRESS", "OUTREACH_WEBHOOK_SECRET"]));
  });

  it("never repeats a configured value", () => {
    const env = { ...good(), POSTGRES_PASSWORD: "zq@" + secret(), OPERATOR_TOKENS: "Amit:admin=zqzqshort", OUTREACH_PUBLIC_BASE_URL: "http://zq.internal" };
    expect(JSON.stringify(preflight(env))).not.toMatch(/zq/);
  });
});

describe("deployment preflight: webhook signature", () => {
  const real = () => ({
    ...good(),
    EMAIL_PROVIDER: "resend",
    RESEND_API_KEY: secret(),
    EMAIL_FROM_ADDRESS: "ops@acme-fab.com",
    OUTREACH_SENDER_LEGAL_NAME: "Acme Fab LLC",
    OUTREACH_SENDER_POSTAL_ADDRESS: "1 Main St, Columbus, OH 43215",
    OUTREACH_PUBLIC_BASE_URL: "https://pulse.acme-fab.com",
    OUTREACH_WEBHOOK_SECRET: secret(),
  });

  it("warns, without blocking, when Resend webhooks have no signing secret", () => {
    const findings = preflight(real());
    expect(findings.filter((f) => f.level === "blocker")).toEqual([]);
    expect(findings.map((f) => f.setting)).toContain("OUTREACH_WEBHOOK_SIGNING_SECRET");
  });

  it("is quiet once the signing secret is set", () => {
    const findings = preflight({ ...real(), OUTREACH_WEBHOOK_SIGNING_SECRET: secret() });
    expect(findings.map((f) => f.setting)).not.toContain("OUTREACH_WEBHOOK_SIGNING_SECRET");
  });
});
