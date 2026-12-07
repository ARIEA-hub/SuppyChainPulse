import { describe, expect, it } from "vitest";
import { clientKey, createThrottle } from "@/lib/auth/throttle";

const options = { maxFailures: 3, windowMs: 1000, maxKeys: 2 };

describe("sign-in throttle", () => {
  it("allows attempts until the failure limit, then blocks with a wait", () => {
    const t = createThrottle(options);
    for (let i = 0; i < 3; i++) {
      expect(t.retryAfterSeconds("a", 100)).toBe(0);
      t.recordFailure("a", 100);
    }
    expect(t.retryAfterSeconds("a", 200)).toBeGreaterThan(0);
  });

  it("releases once the oldest failure ages out of the window", () => {
    const t = createThrottle(options);
    for (let i = 0; i < 3; i++) t.recordFailure("a", 0);
    expect(t.retryAfterSeconds("a", 999)).toBe(1);
    expect(t.retryAfterSeconds("a", 1000)).toBe(0);
  });

  it("keeps addresses apart", () => {
    const t = createThrottle(options);
    for (let i = 0; i < 3; i++) t.recordFailure("a", 0);
    expect(t.retryAfterSeconds("b", 10)).toBe(0);
  });

  it("bounds memory by forgetting the oldest address", () => {
    const t = createThrottle(options);
    for (let i = 0; i < 3; i++) t.recordFailure("a", 0);
    t.recordFailure("b", 0);
    t.recordFailure("c", 0); // evicts "a"
    expect(t.retryAfterSeconds("a", 10)).toBe(0);
  });

  it("uses the first forwarded address, and one shared bucket without it", () => {
    expect(clientKey(new Headers({ "x-forwarded-for": "203.0.113.9, 10.0.0.1" }))).toBe("203.0.113.9");
    expect(clientKey(new Headers())).toBe("unknown");
    expect(clientKey(new Headers({ "x-forwarded-for": "x".repeat(200) }))).toBe("unknown");
  });
});
