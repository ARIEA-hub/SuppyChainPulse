/**
 * Keeping recipients out of a log nobody is watching.
 *
 * The database's gate errors name the address they refused, which is right for the operator running
 * a command and wrong for a line that outlives them. Everything a scheduled job logs goes through
 * this, so the tests are about what cannot get out.
 */
import { describe, expect, it } from "vitest";
import { redactAddresses, redactingLogger, redactValue, REDACTED_ADDRESS } from "@/lib/jobs/redact";
import type { LogMeta } from "@/lib/logger";

describe("redacting addresses from text", () => {
  it("replaces an address and keeps the sentence", () => {
    expect(redactAddresses("suppression list: buyer@supplier.example has opted out; delivery is not permitted")).toBe(
      `suppression list: ${REDACTED_ADDRESS} has opted out; delivery is not permitted`,
    );
  });

  it.each([
    "first.last@example.com",
    "name+tag@sub.domain.example.co.in",
    "o'brien@example.org",
    "UPPER@EXAMPLE.COM",
    "a_b-c%d@x-y.example",
  ])("catches %s", (address) => {
    expect(redactAddresses(`to ${address}.`)).toBe(`to ${REDACTED_ADDRESS}.`);
  });

  it("catches several in one message", () => {
    expect(redactAddresses("a@x.example then b@y.example")).toBe(`${REDACTED_ADDRESS} then ${REDACTED_ADDRESS}`);
  });

  it("leaves text without an address alone", () => {
    expect(redactAddresses("2 candidates considered, 1 promoted")).toBe("2 candidates considered, 1 promoted");
    expect(redactAddresses("")).toBe("");
  });
});

describe("redacting structured values", () => {
  it("reaches nested objects and arrays", () => {
    expect(redactValue({ a: { b: ["x@y.example", { c: "z@w.example" }] }, n: 3, ok: true })).toEqual({
      a: { b: [REDACTED_ADDRESS, { c: REDACTED_ADDRESS }] },
      n: 3,
      ok: true,
    });
  });

  it("turns an Error into its name and redacted message, without the stack", () => {
    const redacted = redactValue(new Error("consent: no basis on file for buyer@supplier.example")) as Record<string, unknown>;
    expect(redacted).toEqual({ name: "Error", message: `consent: no basis on file for ${REDACTED_ADDRESS}` });
    expect(redacted).not.toHaveProperty("stack");
  });

  it("passes through numbers, booleans and null", () => {
    expect(redactValue(null)).toBeNull();
    expect(redactValue(7)).toBe(7);
    expect(redactValue(false)).toBe(false);
  });
});

describe("a logger that cannot emit an address", () => {
  function capture() {
    const lines: Array<{ level: string; message: string; meta?: LogMeta }> = [];
    const sink = (level: string) => (message: string, meta?: LogMeta) => lines.push({ level, message, meta });
    return { lines, inner: { info: sink("info"), warn: sink("warn"), error: sink("error") } };
  }

  it("redacts the message and the metadata at every level", () => {
    const { lines, inner } = capture();
    const logger = redactingLogger(inner);

    logger.info("sent to a@x.example", { to: "b@y.example" });
    logger.warn("refused c@z.example", { error: new Error("d@w.example") });
    logger.error("failed", { reason: "e@v.example", nested: { list: ["f@u.example"] } });

    const everything = JSON.stringify(lines);
    expect(everything).not.toMatch(/@[a-z]+\.example/);
    expect(lines.map((l) => l.level)).toEqual(["info", "warn", "error"]);
    expect(everything).toContain(REDACTED_ADDRESS);
  });

  it("passes a call with no metadata straight through", () => {
    const { lines, inner } = capture();
    redactingLogger(inner).info("plain message");
    expect(lines[0]).toEqual({ level: "info", message: "plain message", meta: undefined });
  });
});
