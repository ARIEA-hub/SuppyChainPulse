/**
 * Who may reach which path when sign-in is required (`REQUIRE_SIGN_IN=1`, set for deployments).
 *
 * Locally the console is read-only without a session, which is fine on a developer's own machine and
 * not fine on a network: reading the supplier register, requirements and the map is itself access.
 * With the gate on, everything needs a session except the few routes that outsiders must reach.
 *
 * The list is of what is open, not of what is closed, so a page added later is protected without
 * anyone remembering to protect it. With the gate on and sign-in unconfigured, nothing but the open
 * routes answers: unconfigured means closed.
 */

/** Exact paths open to anyone. */
const OPEN_EXACT = new Set([
  "/login",
  "/api/auth",
  "/api/health", // container and load-balancer checks
  "/unsubscribe", // a recipient must be able to opt out without an account
  "/api/unsubscribe",
]);

/** Prefixes open to anyone. The webhooks authenticate with their own shared secret and signature. */
const OPEN_PREFIXES = ["/api/outreach/feedback/"];

export type GateDecision = "allow" | "sign-in" | "refuse";

export const isSignInRequired = (env: Record<string, string | undefined>): boolean => env.REQUIRE_SIGN_IN === "1";

export function gateDecision(pathname: string, input: { required: boolean; signedIn: boolean }): GateDecision {
  if (!input.required || input.signedIn) return "allow";
  if (OPEN_EXACT.has(pathname) || OPEN_PREFIXES.some((prefix) => pathname.startsWith(prefix))) return "allow";
  // A person gets the sign-in page; a program gets a plain refusal.
  return pathname.startsWith("/api/") ? "refuse" : "sign-in";
}
