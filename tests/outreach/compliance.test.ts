import { describe, expect, it } from "vitest";
import {
  composeOutreachMessage,
  isUnsubscribeToken,
  listUnsubscribeHeaders,
  loadOutreachSender,
  renderComplianceFooter,
  type OutreachSender,
} from "@/lib/outreach/compliance";

const ENV = {
  OUTREACH_SENDER_LEGAL_NAME: "Example Outreach LLC",
  OUTREACH_SENDER_POSTAL_ADDRESS: "PO Box 1234, Columbus, OH 43216",
  OUTREACH_PUBLIC_BASE_URL: "https://app.demo.example/some/path",
};
const TOKEN = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

describe("loadOutreachSender", () => {
  it("returns null when nothing is configured, so the pipeline queues nothing", () => {
    expect(loadOutreachSender({})).toBeNull();
    expect(loadOutreachSender({ OUTREACH_SENDER_LEGAL_NAME: "  " })).toBeNull();
  });

  it("parses a complete identity and keeps only the origin of the base URL", () => {
    expect(loadOutreachSender(ENV)).toEqual({
      legalName: "Example Outreach LLC",
      postalAddress: "PO Box 1234, Columbus, OH 43216",
      publicBaseUrl: "https://app.demo.example",
      unsubscribeMailbox: null,
    });
  });

  it("refuses a partial identity instead of silently disabling outreach", () => {
    expect(() => loadOutreachSender({ OUTREACH_SENDER_LEGAL_NAME: "Example Outreach LLC" })).toThrow(
      /OUTREACH_SENDER_POSTAL_ADDRESS/,
    );
  });

  it("refuses something that is not a postal address", () => {
    expect(() => loadOutreachSender({ ...ENV, OUTREACH_SENDER_POSTAL_ADDRESS: "Columbus, Ohio" })).toThrow(
      /postal address/,
    );
  });

  it("requires https for unsubscribe links, except on localhost", () => {
    expect(() => loadOutreachSender({ ...ENV, OUTREACH_PUBLIC_BASE_URL: "http://app.demo.example" })).toThrow(/https/);
    expect(loadOutreachSender({ ...ENV, OUTREACH_PUBLIC_BASE_URL: "http://localhost:3000" })?.publicBaseUrl).toBe(
      "http://localhost:3000",
    );
  });
});

describe("compliance footer and headers", () => {
  const sender = loadOutreachSender({ ...ENV, OUTREACH_UNSUBSCRIBE_MAILBOX: "unsubscribe@demo.example" }) as OutreachSender;

  it("identifies the message as an advertisement, the sender, its postal address and the opt-out", () => {
    const footer = renderComplianceFooter(sender, TOKEN);

    expect(footer).toMatch(/commercial message \(advertisement\) from Example Outreach LLC/);
    expect(footer).toContain("Example Outreach LLC, PO Box 1234, Columbus, OH 43216");
    expect(footer).toContain(`https://app.demo.example/unsubscribe?token=${TOKEN}`);
  });

  it("appends the footer to the model's copy without touching the copy", () => {
    const copy = "Subject: New project near you\n\nHello Acme.\n\n";

    const message = composeOutreachMessage(copy, sender, TOKEN);

    expect(message.startsWith("Subject: New project near you\n\nHello Acme.\n\n--\n")).toBe(true);
    expect(message).toContain(TOKEN);
  });

  it("emits RFC 8058 one-click headers pointing at the POST endpoint", () => {
    expect(listUnsubscribeHeaders(sender, TOKEN)).toEqual({
      "List-Unsubscribe": `<https://app.demo.example/api/unsubscribe?token=${TOKEN}>, <mailto:unsubscribe@demo.example?subject=unsubscribe>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
  });

  it("accepts only well-formed tokens", () => {
    expect(isUnsubscribeToken(TOKEN)).toBe(true);
    expect(isUnsubscribeToken("'; DROP TABLE email_suppressions; --")).toBe(false);
    expect(isUnsubscribeToken(undefined)).toBe(false);
  });
});
