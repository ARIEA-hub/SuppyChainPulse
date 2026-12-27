/**
 * What must be true of the configuration before a deployment may start.
 *
 * The application is already careful when unconfigured: no encryption key means identifiers are
 * refused, no operator tokens means nothing can be changed. That is right on a laptop and wrong as a
 * surprise in production, where a weak database password or a copied placeholder is the likelier
 * failure. This says so before anything starts.
 *
 * No finding ever contains a configured value: this output goes to logs.
 */
import { loadAuthConfig } from "@/lib/auth/session";
import { isEncryptionConfigured } from "@/lib/security/secrets";

export interface Finding {
  level: "blocker" | "warning";
  setting: string;
  message: string;
}

type Env = Record<string, string | undefined>;

const MIN_PASSWORD = 20;
const MIN_SECRET = 32;
const PLACEHOLDER = /change[-_ ]?me|placeholder|example|replace[-_ ]?this|^x+$/i;

const value = (env: Env, name: string): string => (env[name] ?? "").trim();

export function preflight(env: Env): Finding[] {
  const findings: Finding[] = [];
  const blocker = (setting: string, message: string) => findings.push({ level: "blocker", setting, message });
  const warning = (setting: string, message: string) => findings.push({ level: "warning", setting, message });

  const strong = (setting: string, minimum: number) => {
    const v = value(env, setting);
    if (v === "") blocker(setting, "is not set.");
    else if (v.length < minimum) blocker(setting, `is shorter than ${minimum} characters.`);
    else if (PLACEHOLDER.test(v)) blocker(setting, "looks like a placeholder.");
  };

  const domain = value(env, "DOMAIN");
  if (domain === "") blocker("DOMAIN", "is not set. Use the public host name, or localhost to try the stack on one machine.");
  else if (/[/:\s]/.test(domain)) blocker("DOMAIN", "must be a bare host name: no scheme, port, path or spaces.");

  strong("POSTGRES_PASSWORD", MIN_PASSWORD);
  const password = value(env, "POSTGRES_PASSWORD");
  if (password !== "" && !/^[A-Za-z0-9_-]+$/.test(password)) {
    blocker("POSTGRES_PASSWORD", "may only use letters, digits, - and _, because it is placed inside a connection address.");
  }

  // Redis holds the job queue; anything on the compose network that could reach it unauthenticated
  // could queue work. Same rules as the database password, for the same reason (it sits in a URL).
  strong("REDIS_PASSWORD", MIN_PASSWORD);
  const redisPassword = value(env, "REDIS_PASSWORD");
  if (redisPassword !== "" && !/^[A-Za-z0-9_-]+$/.test(redisPassword)) {
    blocker("REDIS_PASSWORD", "may only use letters, digits, - and _, because it is placed inside a connection address.");
  }

  strong("OPERATOR_SESSION_SECRET", MIN_SECRET);
  const auth = loadAuthConfig(env);
  const operators = [...auth.operators.values()];
  const entries = value(env, "OPERATOR_TOKENS").split(",").filter((entry) => entry.trim() !== "").length;
  if (operators.length === 0) blocker("OPERATOR_TOKENS", "names no operator, so nobody could sign in.");
  else {
    // The application drops a malformed or short entry without a word; at deployment that is a surprise.
    if (entries > operators.length) blocker("OPERATOR_TOKENS", "has an entry that would be ignored: a short token, an unknown role or a repeated name.");
    if (operators.some((o) => o.token.length < MIN_SECRET || PLACEHOLDER.test(o.token))) {
      blocker("OPERATOR_TOKENS", `has a token that is shorter than ${MIN_SECRET} characters or a placeholder.`);
    }
    if (new Set(operators.map((o) => o.token)).size !== operators.length) blocker("OPERATOR_TOKENS", "gives two operators the same token.");
    if (!operators.some((o) => o.role === "approver" || o.role === "admin")) warning("OPERATOR_TOKENS", "has no approver or admin, so nothing can be approved.");
  }

  if (!isEncryptionConfigured(env)) blocker("IDENTIFIER_ENCRYPTION_KEY", "must be 32 random bytes, base64 encoded.");

  const baseUrl = value(env, "OUTREACH_PUBLIC_BASE_URL");
  if (baseUrl !== "" && !baseUrl.startsWith("https://")) blocker("OUTREACH_PUBLIC_BASE_URL", "must start with https://, because unsubscribe links are built on it.");

  const provider = value(env, "EMAIL_PROVIDER") || "file";
  const providerKeys: Record<string, string[]> = {
    file: [],
    postmark: ["POSTMARK_SERVER_TOKEN"],
    resend: ["RESEND_API_KEY"],
    ses: ["AWS_REGION", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
  };
  if (!(provider in providerKeys)) blocker("EMAIL_PROVIDER", "must be file, postmark, resend or ses.");
  else if (provider === "file") warning("EMAIL_PROVIDER", "is file: messages are written to disk and nothing is sent.");
  else {
    for (const key of providerKeys[provider]) if (value(env, key) === "") blocker(key, `is needed by EMAIL_PROVIDER=${provider}.`);
    for (const key of ["EMAIL_FROM_ADDRESS", "OUTREACH_SENDER_LEGAL_NAME", "OUTREACH_SENDER_POSTAL_ADDRESS", "OUTREACH_PUBLIC_BASE_URL"]) {
      if (value(env, key) === "") blocker(key, "is needed before a real email provider may be used.");
    }
    strong("OUTREACH_WEBHOOK_SECRET", MIN_SECRET);
    if (provider === "resend" && value(env, "OUTREACH_WEBHOOK_SIGNING_SECRET") === "") {
      warning("OUTREACH_WEBHOOK_SIGNING_SECRET", "is not set: Resend bounce and complaint webhooks are accepted on the shared secret alone, without checking the provider's signature.");
    }
  }

  if (value(env, "EMAIL_SKIP_DNS_CHECK_REASON") !== "") warning("EMAIL_SKIP_DNS_CHECK_REASON", "is set: the sender domain check is being overridden.");
  if (value(env, "SAFE_TO_SAY_ENABLED") === "1") warning("SAFE_TO_SAY_ENABLED", "is on. It must have had a legal review first (docs/SAFE_TO_SAY.md).");
  if (value(env, "OPENAI_API_KEY") === "") warning("OPENAI_API_KEY", "is not set: rules cannot be embedded or promoted.");
  if (value(env, "ANTHROPIC_API_KEY") === "") warning("ANTHROPIC_API_KEY", "is not set: outreach copy is not drafted.");

  return findings;
}
