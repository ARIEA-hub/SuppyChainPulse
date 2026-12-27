import { describe, expect, it } from "vitest";
import { publicReason } from "@/lib/http/public-error";

const withCode = (message: string, code: string) => Object.assign(new Error(message), { code });

describe("publicReason", () => {
  it("passes through a message we wrote", () => {
    expect(publicReason(new Error("That candidate was already promoted."))).toBe("That candidate was already promoted.");
  });

  it("passes through exceptions our own triggers and checks raise", () => {
    expect(publicReason(withCode("outreach compliance: match has no unsubscribe token", "P0001"))).toMatch(/unsubscribe token/);
    expect(publicReason(withCode("privacy gate: refused", "23514"))).toMatch(/privacy gate/);
  });

  it.each([
    ["unique violation quoting key values", withCode('duplicate key value violates unique constraint "x" Key (email)=(a@b.c) already exists', "23505")],
    ["syntax error quoting SQL", withCode('syntax error at or near "SELEC"', "42601")],
    ["refused connection quoting an address", withCode("connect ECONNREFUSED 10.0.0.5:5432", "ECONNREFUSED")],
  ])("hides %s", (_label, error) => {
    const out = publicReason(error);
    expect(out).toMatch(/server log/);
    expect(out).not.toMatch(/a@b\.c|SELEC|10\.0\.0\.5/);
  });

  it("is safe for things that are not errors, and caps a long message", () => {
    expect(publicReason("boom")).toMatch(/server log/);
    expect(publicReason(new Error("x".repeat(1000)))).toHaveLength(300);
  });
});
