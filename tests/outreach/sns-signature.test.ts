/**
 * SNS message-signature verification.
 *
 * Signed with a real RSA key pair generated in the test, so the verification path is exercised end
 * to end rather than mocked. No network: the certificate is injected.
 *
 * The case that matters most is the forged `SigningCertURL`. The URL arrives inside the message
 * being authenticated, so an implementation that fetches it before checking it will happily verify
 * an attacker's message against the attacker's own certificate.
 */
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { X509Certificate } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  canonicalString,
  clearCertificateCache,
  isValidSigningCertUrl,
  verifySnsSignature,
  type SnsMessage,
} from "@/lib/outreach/sns-signature";

/** A self-signed certificate is enough: verification only needs the public key inside it. */
function keyPair(): { privateKey: KeyObject; certificatePem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  // node:crypto cannot mint an X.509 certificate, but a PEM public key verifies identically.
  return { privateKey, certificatePem: publicKey.export({ type: "spki", format: "pem" }).toString() };
}

const CERT_URL = "https://sns.us-east-1.amazonaws.com/SimpleNotificationService-abc123.pem";

function notification(overrides: Partial<SnsMessage> = {}): SnsMessage {
  return {
    Type: "Notification",
    MessageId: "11111111-2222-3333-4444-555555555555",
    TopicArn: "arn:aws:sns:us-east-1:123456789012:ses-feedback",
    Message: '{"notificationType":"Bounce"}',
    Timestamp: "2026-10-13T12:00:00.000Z",
    SignatureVersion: "2",
    SigningCertURL: CERT_URL,
    ...overrides,
  };
}

function sign(message: SnsMessage, privateKey: KeyObject, algorithm = "RSA-SHA256"): string {
  const signer = createSign(algorithm);
  signer.update(canonicalString(message) ?? "", "utf8");
  return signer.sign(privateKey, "base64");
}

describe("isValidSigningCertUrl", () => {
  it("accepts the AWS SNS certificate hosts", () => {
    expect(isValidSigningCertUrl(CERT_URL)).toBe(true);
    expect(isValidSigningCertUrl("https://sns.ap-southeast-2.amazonaws.com/x.pem")).toBe(true);
    expect(isValidSigningCertUrl("https://sns.cn-north-1.amazonaws.com.cn/x.pem")).toBe(true);
  });

  it("rejects everything an attacker would reach for", () => {
    const forged = [
      "http://sns.us-east-1.amazonaws.com/x.pem", // not https
      "https://sns.us-east-1.amazonaws.com.evil.test/x.pem", // suffix attack
      "https://evil.test/sns.us-east-1.amazonaws.com/x.pem", // path, not host
      "https://evil.test/x.pem",
      "https://sns.us-east-1.amazonaws.com/x.txt", // not a .pem
      "https://amazonaws.com/x.pem", // bare apex
      "not a url",
    ];
    for (const url of forged) expect(isValidSigningCertUrl(url)).toBe(false);
  });
});

describe("canonicalString", () => {
  it("emits the signed fields in SNS's order", () => {
    expect(canonicalString(notification({ Subject: "hello" }))).toBe(
      "Message\n" +
        '{"notificationType":"Bounce"}\n' +
        "MessageId\n11111111-2222-3333-4444-555555555555\n" +
        "Subject\nhello\n" +
        "Timestamp\n2026-10-13T12:00:00.000Z\n" +
        "TopicArn\narn:aws:sns:us-east-1:123456789012:ses-feedback\n" +
        "Type\nNotification\n",
    );
  });

  it("omits Subject entirely when absent, rather than signing an empty one", () => {
    expect(canonicalString(notification())).not.toContain("Subject");
  });

  it("uses the subscription fields for a confirmation", () => {
    const canonical = canonicalString(
      notification({ Type: "SubscriptionConfirmation", Token: "tok", SubscribeURL: "https://sns.example/confirm" }),
    );
    expect(canonical).toContain("SubscribeURL\nhttps://sns.example/confirm\n");
    expect(canonical).toContain("Token\ntok\n");
  });

  it("refuses an unknown message type", () => {
    expect(canonicalString(notification({ Type: "SomethingElse" }))).toBeNull();
  });
});

describe("verifySnsSignature", () => {
  beforeEach(() => clearCertificateCache());

  it("accepts a genuinely signed message", async () => {
    const { privateKey, certificatePem } = keyPair();
    const message = notification();
    message.Signature = sign(message, privateKey);

    const result = await verifySnsSignature(message, { fetchCertificate: async () => certificatePem });

    expect(result).toEqual({ ok: true });
  });

  it("accepts SignatureVersion 1 (RSA-SHA1), which SES still emits", async () => {
    const { privateKey, certificatePem } = keyPair();
    const message = notification({ SignatureVersion: "1" });
    message.Signature = sign(message, privateKey, "RSA-SHA1");

    expect(await verifySnsSignature(message, { fetchCertificate: async () => certificatePem })).toEqual({ ok: true });
  });

  it("rejects a message whose body was altered after signing", async () => {
    const { privateKey, certificatePem } = keyPair();
    const message = notification();
    message.Signature = sign(message, privateKey);
    message.Message = '{"notificationType":"Complaint"}';

    const result = await verifySnsSignature(message, { fetchCertificate: async () => certificatePem });

    expect(result).toEqual({ ok: false, reason: "signature does not match" });
  });

  it("rejects a signature made with a different key", async () => {
    const attacker = keyPair();
    const real = keyPair();
    const message = notification();
    message.Signature = sign(message, attacker.privateKey);

    const result = await verifySnsSignature(message, { fetchCertificate: async () => real.certificatePem });

    expect(result).toEqual({ ok: false, reason: "signature does not match" });
  });

  it("never fetches a certificate from a host that is not AWS", async () => {
    const { privateKey, certificatePem } = keyPair();
    const message = notification({ SigningCertURL: "https://evil.test/cert.pem" });
    message.Signature = sign(message, privateKey);
    const fetchCertificate = vi.fn(async () => certificatePem);

    const result = await verifySnsSignature(message, { fetchCertificate });

    expect(result).toEqual({ ok: false, reason: "SigningCertURL is not an AWS SNS certificate URL" });
    // The point of the check: no request is made at all. Fetching first would be the forgery.
    expect(fetchCertificate).not.toHaveBeenCalled();
  });

  it("refuses an unsupported signature version", async () => {
    const message = notification({ SignatureVersion: "3", Signature: "whatever" });

    expect(await verifySnsSignature(message)).toEqual({ ok: false, reason: "unsupported SignatureVersion 3" });
  });

  it("reports a certificate fetch failure instead of passing", async () => {
    const message = notification({ Signature: "whatever" });

    const result = await verifySnsSignature(message, {
      fetchCertificate: async () => {
        throw new Error("certificate fetch failed: HTTP 404");
      },
    });

    expect(result).toEqual({ ok: false, reason: "certificate fetch failed: HTTP 404" });
  });

  it("caches the certificate rather than fetching per message", async () => {
    const { privateKey, certificatePem } = keyPair();
    const fetchCertificate = vi.fn(async () => certificatePem);
    const first = notification();
    first.Signature = sign(first, privateKey);
    const second = notification({ MessageId: "66666666-7777-8888-9999-000000000000" });
    second.Signature = sign(second, privateKey);

    expect(await verifySnsSignature(first, { fetchCertificate })).toEqual({ ok: true });
    expect(await verifySnsSignature(second, { fetchCertificate })).toEqual({ ok: true });

    expect(fetchCertificate).toHaveBeenCalledTimes(1);
  });

  it("refuses a message with no signature at all", async () => {
    expect(await verifySnsSignature(notification())).toEqual({
      ok: false,
      reason: "missing Signature or SigningCertURL",
    });
  });
});

describe("X509 sanity", () => {
  it("node can parse a PEM public key, which is what the verifier is given", () => {
    const { certificatePem } = keyPair();
    expect(certificatePem).toContain("BEGIN PUBLIC KEY");
    // Guards against someone "simplifying" the verifier into X509Certificate-only handling.
    expect(() => new X509Certificate(certificatePem)).toThrow();
  });
});
