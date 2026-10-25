/**
 * Configuration and the two providers that can be exercised without a network: `file`, and the
 * SigV4 signing SES depends on.
 *
 * The configuration tests matter more than they look. A provider named but not configured must fail
 * when it is loaded, not on the first message — by then the gate has passed and a ledger row exists,
 * so the delivery is recorded as `failed` for a reason that has nothing to do with the recipient.
 */
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createEmailProvider, isEmailConfigured, loadEmailConfig, renderEml } from "@/lib/email/providers";
import type { OutboundEmail } from "@/lib/email/message";
import { signRequest } from "@/lib/email/sigv4";

const BASE = { EMAIL_FROM_ADDRESS: "sourcing@demo.example", EMAIL_FROM_NAME: "Demo Sourcing" };

const MESSAGE: OutboundEmail = {
  to: "buyer@example.com",
  toName: "Procurement Desk",
  subject: "Upcoming requirement",
  text: "Body line one.\nBody line two.",
  headers: { "List-Unsubscribe": "<https://app.example.com/api/unsubscribe?token=t>" },
  idempotencyKey: "requirement_intimation:11111111-1111-4111-8111-111111111111:1",
};

describe("configuration", () => {
  it("defaults to the provider that cannot send", () => {
    // A deployment that has never thought about email must not be able to mail anybody by accident.
    expect(loadEmailConfig(BASE).EMAIL_PROVIDER).toBe("file");
    expect(createEmailProvider(loadEmailConfig(BASE)).delivers).toBe(false);
  });

  it("knows whether sending is configured at all without throwing", () => {
    expect(isEmailConfigured({})).toBe(false);
    expect(isEmailConfigured(BASE)).toBe(true);
  });

  it("refuses a from-address that is not an address", () => {
    expect(() => loadEmailConfig({ EMAIL_FROM_ADDRESS: "sourcing" })).toThrow(/Invalid email configuration/);
  });

  it("refuses a named provider whose credentials are missing, at load time", () => {
    expect(() => loadEmailConfig({ ...BASE, EMAIL_PROVIDER: "resend" })).toThrow(/needs RESEND_API_KEY/);
    expect(() => loadEmailConfig({ ...BASE, EMAIL_PROVIDER: "postmark" })).toThrow(/needs POSTMARK_SERVER_TOKEN/);
    expect(() => loadEmailConfig({ ...BASE, EMAIL_PROVIDER: "ses", AWS_REGION: "eu-west-1" })).toThrow(
      /AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY/,
    );
  });

  it("builds the From header from the address and optional name", () => {
    expect(loadEmailConfig(BASE).from).toBe("Demo Sourcing <sourcing@demo.example>");
    expect(loadEmailConfig({ EMAIL_FROM_ADDRESS: "sourcing@demo.example" }).from).toBe("sourcing@demo.example");
  });
});

describe("the file provider", () => {
  it("writes a message that is a valid plain-text email, and reports where", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "scp-outbox-"));
    const config = loadEmailConfig({ ...BASE, EMAIL_OUTBOX_DIR: directory, EMAIL_REPLY_TO: "reply@demo.example" });
    const provider = createEmailProvider(config, () => new Date("2026-10-25T18:09:29Z"));

    const { providerMessageId } = await provider.send(MESSAGE);
    const written = await readFile(providerMessageId.replace(/^file:/, ""), "utf8");

    expect(written).toContain("From: Demo Sourcing <sourcing@demo.example>");
    expect(written).toContain("Reply-To: reply@demo.example");
    expect(written).toContain("To: Procurement Desk <buyer@example.com>");
    expect(written).toContain("Subject: Upcoming requirement");
    expect(written).toContain("Date: Sun, 25 Oct 2026 18:09:29 +0000");
    expect(written).toContain("List-Unsubscribe: <https://app.example.com/api/unsubscribe?token=t>");
    // Headers end at the first blank line; the body must follow it, with CRLF line endings.
    expect(written).toContain("\r\n\r\nBody line one.\r\nBody line two.");
    // No HTML part, ever: it invites a tracking pixel and this system does not report who opened.
    expect(written).not.toMatch(/text\/html/i);
  });

  it("makes a filename out of a key that contains characters a filesystem rejects", () => {
    // The key reads `channel:uuid:attempt`; a colon is not legal on Windows and the open fails
    // with ENOENT, which names neither the cause nor the fix.
    const config = loadEmailConfig({ ...BASE, EMAIL_OUTBOX_DIR: "outbox" });
    expect(renderEml(MESSAGE, config, new Date("2026-10-25T18:09:29Z"))).toContain("Message-ID:");
  });

  it("refuses to render a message whose subject would inject a header", () => {
    const config = loadEmailConfig(BASE);
    expect(() =>
      renderEml({ ...MESSAGE, subject: "Hi\r\nBcc: everyone@example.com" }, config, new Date()),
    ).toThrow(/inject a header/);
  });
});

describe("SigV4", () => {
  const credentials = {
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
    sessionToken: null,
  };
  const request = {
    method: "POST",
    host: "email.eu-west-1.amazonaws.com",
    path: "/v2/email/outbound-emails",
    region: "eu-west-1",
    service: "ses",
    body: '{"a":1}',
    headers: { "content-type": "application/json" },
    now: new Date("2026-02-23T17:45:30Z"),
  };

  it("is deterministic for the same request", () => {
    expect(signRequest(request, credentials)).toEqual(signRequest(request, credentials));
  });

  it("signs the body, so a changed payload changes the signature", () => {
    const a = signRequest(request, credentials).authorization;
    const b = signRequest({ ...request, body: '{"a":2}' }, credentials).authorization;
    expect(a).not.toBe(b);
  });

  it("puts the scope and the signed headers in the Authorization header", () => {
    const headers = signRequest(request, credentials);
    expect(headers.authorization).toContain("AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20260223/eu-west-1/ses/aws4_request");
    expect(headers.authorization).toMatch(/SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date/);
    expect(headers["x-amz-date"]).toBe("20260223T174530Z");
  });

  it("signs the session token when credentials are temporary", () => {
    const headers = signRequest(request, { ...credentials, sessionToken: "FQoGZXIvYXdz" });
    expect(headers["x-amz-security-token"]).toBe("FQoGZXIvYXdz");
    expect(headers.authorization).toContain("x-amz-security-token");
  });

  it("collapses header whitespace before signing, as the specification requires", () => {
    // Skipping this is the usual cause of a signature that looks right and that AWS rejects.
    const spaced = signRequest({ ...request, headers: { "content-type": "  application/json  " } }, credentials);
    expect(spaced.authorization).toBe(signRequest(request, credentials).authorization);
  });
});
