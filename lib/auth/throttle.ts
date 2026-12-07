/**
 * Sign-in attempt limiter.
 *
 * Tokens are 256-bit random values, so guessing is impractical; the limiter exists so that an
 * attacker, or a script someone left running with an old token, cannot hammer the endpoint for
 * ever, and so that the log shows it. Keyed by client address, in process memory: the production
 * stack runs one web container, and a restart clearing the counters only gives an attacker a fresh
 * window, which is the same position as before. A second web instance would need a shared store.
 *
 * After `maxFailures` rejected attempts inside `windowMs`, further attempts are refused until the
 * oldest failure ages out. Successful sign-ins do not count and do not reset it, so a valid token
 * cannot be used to launder an attack.
 */
export interface ThrottleOptions {
  maxFailures: number;
  windowMs: number;
  /** Hard cap on remembered addresses so a flood of distinct addresses cannot exhaust memory. */
  maxKeys: number;
}

export const DEFAULT_THROTTLE: ThrottleOptions = { maxFailures: 8, windowMs: 15 * 60 * 1000, maxKeys: 10_000 };

export interface Throttle {
  /** Seconds to wait if blocked, otherwise 0. */
  retryAfterSeconds(key: string, now?: number): number;
  recordFailure(key: string, now?: number): void;
}

export function createThrottle(options: ThrottleOptions = DEFAULT_THROTTLE): Throttle {
  const failures = new Map<string, number[]>();

  const live = (key: string, now: number): number[] => {
    const recent = (failures.get(key) ?? []).filter((at) => now - at < options.windowMs);
    if (recent.length === 0) failures.delete(key);
    else failures.set(key, recent);
    return recent;
  };

  return {
    retryAfterSeconds(key, now = Date.now()) {
      const recent = live(key, now);
      if (recent.length < options.maxFailures) return 0;
      return Math.max(1, Math.ceil((recent[0] + options.windowMs - now) / 1000));
    },
    recordFailure(key, now = Date.now()) {
      if (!failures.has(key) && failures.size >= options.maxKeys) {
        // Drop the oldest-inserted key; Map iterates in insertion order.
        const oldest = failures.keys().next().value;
        if (oldest !== undefined) failures.delete(oldest);
      }
      failures.set(key, [...live(key, now), now]);
    },
  };
}

/**
 * The client address as the reverse proxy reports it. Only the proxy sets this header in the
 * production stack (Caddy overwrites it), so it is not attacker-controlled there. Without a proxy it
 * is absent and every client shares one bucket, which errs towards blocking, not towards allowing.
 */
export function clientKey(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded && forwarded.length <= 64 ? forwarded : "unknown";
}
