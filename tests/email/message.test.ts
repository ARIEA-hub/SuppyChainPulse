/**
 * Turning stored text into a message. Every failure here would otherwise become a real email: a
 * subject this code invented, a footer for somebody else's address, or a header carrying a line
 * break that turns the rest of the message into whatever the injector wrote.
 */
import { describe, expect, it } from "vitest";
import {
  assertHeaderSafe,
  formatAddress,
  MessageFormatError,
  renderIntimation,
  renderQueuedMatch,
  splitCopy,
} from "@/lib/email/message";
import type { OutreachSender } from "@/lib/outreach/compliance";

const SENDER: OutreachSender = {
  legalName: "Demo Works Pvt Ltd",
  postalAddress: "221 Residency Road, Bengaluru 560025, India",
  publicBaseUrl: "https://app.example.com",
  unsubscribeMailbox: null,
};
const TOKEN = "a41525b2-0b1e-4603-813a-c7127e818079";

describe("splitting stored copy", () => {
  it("takes the subject off the first line", () => {
    expect(splitCopy("Subject: Pump capacity\n\nWe need 400 units.")).toEqual({
      subject: "Pump capacity",
      body: "We need 400 units.",
    });
  });

  it("accepts CRLF and an unconventional amount of blank space", () => {
    expect(splitCopy("subject:   Pump capacity  \r\n\r\n\r\nWe need 400 units.")).toEqual({
      subject: "Pump capacity",
      body: "We need 400 units.",
    });
  });

  it("refuses copy with no subject line rather than inventing one", () => {
    // A message that goes out under a subject this code made up is a message nobody wrote.
    expect(() => splitCopy("We need 400 units.")).toThrow(MessageFormatError);
    expect(() => splitCopy("Subject:\n\nWe need 400 units.")).toThrow(/empty "Subject:" line/);
  });

  it("refuses a subject with no body", () => {
    expect(() => splitCopy("Subject: Pump capacity\n\n   ")).toThrow(/no body/);
  });
});

describe("rendering an intimation", () => {
  it("appends the footer for this recipient's token", () => {
    const { subject, body } = renderIntimation({ subject: "Pump capacity", body: "We need 400." }, SENDER, TOKEN);

    expect(subject).toBe("Pump capacity");
    expect(body).toContain("We need 400.");
    expect(body).toContain(`https://app.example.com/unsubscribe?token=${TOKEN}`);
    expect(body).toContain("Demo Works Pvt Ltd, 221 Residency Road");
    expect(body).toContain("commercial message (advertisement)");
  });

  it("refuses an empty subject or body", () => {
    expect(() => renderIntimation({ subject: " ", body: "x" }, SENDER, TOKEN)).toThrow(/no subject/);
    expect(() => renderIntimation({ subject: "x", body: " " }, SENDER, TOKEN)).toThrow(/no body/);
  });
});

describe("rendering a queued match", () => {
  it("verifies the footer rather than appending a second one", () => {
    const copy = `Subject: Your crew\n\nBody text.\n\nunsubscribe here: https://app.example.com/unsubscribe?token=${TOKEN}`;
    const { body } = renderQueuedMatch(copy, TOKEN);

    // One link, not two: the matcher already composed the footer when it queued the row.
    expect(body.match(/\/unsubscribe\?token=/g)).toHaveLength(1);
    expect(body).not.toContain("commercial message (advertisement)");
  });

  it("refuses copy whose token is missing, instead of quietly mailing it", () => {
    expect(() => renderQueuedMatch("Subject: Your crew\n\nNo footer here.", TOKEN)).toThrow(/re-queue it/);
  });
});

describe("addresses and headers", () => {
  it("quotes a display name only when it needs it", () => {
    expect(formatAddress("a@b.example", "Procurement Desk")).toBe("Procurement Desk <a@b.example>");
    expect(formatAddress("a@b.example", null)).toBe("a@b.example");
    expect(formatAddress("a@b.example", "  ")).toBe("a@b.example");
  });

  it("quotes and escapes a name containing a comma or a quote", () => {
    expect(formatAddress("a@b.example", "Works, Pvt Ltd")).toBe('"Works, Pvt Ltd" <a@b.example>');
    expect(formatAddress("a@b.example", 'The "Big" Shop')).toBe('"The \\"Big\\" Shop" <a@b.example>');
  });

  it("refuses a header value containing a line break", () => {
    // Without this a crafted supplier name appends headers of its own choosing.
    expect(() => assertHeaderSafe("Subject", "Hello\r\nBcc: everyone@example.com")).toThrow(/inject a header/);
    expect(() => assertHeaderSafe("Subject", "Hello\nBcc: everyone@example.com")).toThrow(/inject a header/);
    expect(() => assertHeaderSafe("Subject", "Hello there")).not.toThrow();
  });
});
