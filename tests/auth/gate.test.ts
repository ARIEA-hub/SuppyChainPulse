import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { gateDecision, isSignInRequired } from "@/lib/auth/gate";

const closed = { required: true, signedIn: false };

describe("the sign-in gate", () => {
  it("is off unless asked for exactly", () => {
    expect(isSignInRequired({})).toBe(false);
    expect(isSignInRequired({ REQUIRE_SIGN_IN: "true" })).toBe(false);
    expect(isSignInRequired({ REQUIRE_SIGN_IN: "1" })).toBe(true);
    expect(gateDecision("/counterparties", { required: false, signedIn: false })).toBe("allow");
  });

  it("lets a signed-in profile in", () => {
    expect(gateDecision("/counterparties", { required: true, signedIn: true })).toBe("allow");
  });

  it("keeps the routes outsiders must reach open", () => {
    for (const path of ["/login", "/api/auth", "/api/health", "/unsubscribe", "/api/unsubscribe", "/api/outreach/feedback/ses"]) {
      expect(gateDecision(path, closed), path).toBe("allow");
    }
  });

  it("sends a person to sign in and refuses a program", () => {
    expect(gateDecision("/requirements/abc", closed)).toBe("sign-in");
    expect(gateDecision("/api/requirements", closed)).toBe("refuse");
  });

  it("does not open a path that merely starts like an open one", () => {
    for (const path of ["/login-as", "/api/authx", "/api/health/details", "/unsubscribe/all", "/api/outreach/feedback"]) {
      expect(gateDecision(path, closed), path).not.toBe("allow");
    }
  });

  it("protects every page and route in the app except the listed ones, including ones added later", () => {
    const app = join(__dirname, "..", "..", "app");
    const walk = (directory: string): string[] =>
      readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? walk(join(directory, entry.name)) : /^(page|route)\.tsx?$/.test(entry.name) ? [directory] : [],
      );
    const open = walk(app)
      .map((directory) => `/${relative(app, directory).split(sep).join("/")}`.replace(/\[[^\]]+\]/g, "x"))
      .filter((path) => gateDecision(path, closed) === "allow")
      .sort();
    expect(open).toEqual(["/api/auth", "/api/health", "/api/outreach/feedback/x", "/api/unsubscribe", "/login", "/unsubscribe"]);
  });
});
