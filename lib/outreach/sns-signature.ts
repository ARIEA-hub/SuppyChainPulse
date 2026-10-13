/**
 * Verification of Amazon SNS message signatures.
 *
 * A forged event on the feedback webhook suppresses a real contractor — a denial of service against
 * the sender's own pipeline, and a silent one, because a suppressed address simply stops being
 * contacted. The shared secret guards the URL; this proves the message actually came from SNS.
 *
 * Two details carry most of the security here:
 *
 *   1. **The signing certificate URL is attacker-supplied.** It arrives inside the very message
 *      being authenticated, so fetching it naively is server-side request forgery with extra steps:
 *      a forger points `SigningCertURL` at a host they control, serves their own certificate, and
 *      signs whatever they like. The URL is therefore checked before anything is fetched — https,
 *      and a host that is exactly `sns.<region>.amazonaws.com` (or the China and GovCloud
 *      equivalents), with a path ending in `.pem`.
 *   2. **The canonical string must be built in SNS's exact field order**, with only the fields that
 *      message type defines. Including `Subject` when absent, or sorting differently, produces a
 *      valid-looking failure that is easy to misdiagnose as a bad key.
 *
 * `SignatureVersion` 1 is RSA-SHA1 and 2 is RSA-SHA256. Both are accepted because SES still emits
 * version 1 on some topics; the signature covers the whole canonical string either way.
 *
 * Certificates are cached by URL for an hour: SNS rotates them rarely, and a fetch per webhook call
 * would be both slow and a useful amplifier for anyone who found the endpoint.
 */
import { createVerify } from "node:crypto";

/** Fields that form the canonical string, in the order SNS requires, per message type. */
const SIGNED_FIELDS: Record<string, readonly string[]> = {
  Notification: ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"],
  SubscriptionConfirmation: ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"],
  UnsubscribeConfirmation: ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"],
};

const CERT_HOST = /^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/;
const CERT_CACHE_MS = 60 * 60 * 1000;

export interface SnsMessage {
  Type?: string;
  MessageId?: string;
  TopicArn?: string;
  Subject?: string;
  Message?: string;
  Timestamp?: string;
  Token?: string;
  SubscribeURL?: string;
  SignatureVersion?: string;
  Signature?: string;
  SigningCertURL?: string;
  [key: string]: unknown;
}

export type SnsVerification = { ok: true } | { ok: false; reason: string };

/**
 * Is this a URL SNS could legitimately have sent? Checked before any network call, because the URL
 * comes from the unauthenticated body.
 */
export function isValidSigningCertUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return url.protocol === "https:" && CERT_HOST.test(url.hostname) && url.pathname.endsWith(".pem");
}

/** The exact bytes SNS signed: `Field\nValue\n` for each present signed field, in order. */
export function canonicalString(message: SnsMessage): string | null {
  const fields = SIGNED_FIELDS[message.Type ?? ""];
  if (fields === undefined) return null;
  let canonical = "";
  for (const field of fields) {
    const value = message[field];
    // Subject is optional; a field that is absent is omitted entirely rather than sent empty.
    if (value === undefined || value === null) continue;
    canonical += `${field}\n${String(value)}\n`;
  }
  return canonical;
}

type Fetcher = (url: string) => Promise<string>;

const certCache = new Map<string, { pem: string; fetchedAt: number }>();

async function defaultFetchCertificate(url: string): Promise<string> {
  const response = await fetch(url, { redirect: "error" });
  if (!response.ok) throw new Error(`certificate fetch failed: HTTP ${response.status}`);
  return response.text();
}

/** Exposed for tests; also lets an operator drop a stale certificate without a restart. */
export function clearCertificateCache(): void {
  certCache.clear();
}

export interface VerifyOptions {
  /** Injected in tests so the suite never makes a network call. */
  fetchCertificate?: Fetcher;
  now?: number;
}

export async function verifySnsSignature(
  message: SnsMessage,
  options: VerifyOptions = {},
): Promise<SnsVerification> {
  const { Signature: signature, SigningCertURL: certUrl, SignatureVersion: version } = message;

  if (!signature || !certUrl) return { ok: false, reason: "missing Signature or SigningCertURL" };
  if (version !== "1" && version !== "2") return { ok: false, reason: `unsupported SignatureVersion ${version}` };
  // Before any fetch: the URL is part of the payload being authenticated.
  if (!isValidSigningCertUrl(certUrl)) return { ok: false, reason: "SigningCertURL is not an AWS SNS certificate URL" };

  const canonical = canonicalString(message);
  if (canonical === null) return { ok: false, reason: `unsupported SNS message type ${message.Type}` };

  const now = options.now ?? Date.now();
  const cached = certCache.get(certUrl);
  let pem: string;
  if (cached !== undefined && now - cached.fetchedAt < CERT_CACHE_MS) {
    pem = cached.pem;
  } else {
    try {
      pem = await (options.fetchCertificate ?? defaultFetchCertificate)(certUrl);
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : "certificate fetch failed" };
    }
    certCache.set(certUrl, { pem, fetchedAt: now });
  }

  try {
    const verifier = createVerify(version === "1" ? "RSA-SHA1" : "RSA-SHA256");
    verifier.update(canonical, "utf8");
    return verifier.verify(pem, signature, "base64")
      ? { ok: true }
      : { ok: false, reason: "signature does not match" };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "verification failed" };
  }
}
