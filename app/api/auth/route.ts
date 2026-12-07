/**
 * Operator sign-in and sign-out.
 *
 * A plain form post, so it works without client JavaScript and there is no token-handling code in
 * the browser to leak one. The token is never echoed back, never logged, and never placed in a URL:
 * a query string ends up in history, in referrers and in access logs.
 *
 * Failures are deliberately uniform — "that token was not accepted" — because distinguishing an
 * unknown operator from a wrong token tells an attacker which half to keep guessing.
 */
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import {
  isAuthConfigured,
  issueSession,
  loadAuthConfig,
  operatorForToken,
  sessionCookieOptions,
  SESSION_COOKIE,
} from "@/lib/auth/session";
import { clientKey, createThrottle } from "@/lib/auth/throttle";
import { consoleLogger } from "@/lib/logger";

const throttle = createThrottle();

function back(request: Request, path: string): NextResponse {
  return NextResponse.redirect(new URL(path, request.url), { status: 303 });
}

export async function POST(request: Request): Promise<NextResponse> {
  const form = await request.formData();

  // Sign-out posts here too: an HTML form can only issue GET or POST, so the intent is a field.
  if (String(form.get("intent") ?? "") === "signout") {
    (await cookies()).delete(SESSION_COOKIE);
    return back(request, "/operations");
  }

  const config = loadAuthConfig();
  if (!isAuthConfigured(config)) {
    // Unconfigured means read-only, never open: there is nothing to sign in to.
    return back(request, "/login?error=unconfigured");
  }

  const key = clientKey(request.headers);
  if (throttle.retryAfterSeconds(key) > 0) {
    consoleLogger.warn("Operator sign-in refused: too many failed attempts");
    return back(request, "/login?error=slow-down");
  }

  const token = String(form.get("token") ?? "");
  const operator = operatorForToken(config, token);

  if (operator === null) {
    throttle.recordFailure(key);
    consoleLogger.warn("Operator sign-in rejected");
    return back(request, "/login?error=rejected");
  }

  const store = await cookies();
  store.set(SESSION_COOKIE, issueSession(operator, config), sessionCookieOptions(request.url));
  consoleLogger.info("Operator signed in", { operator: operator.name });
  return back(request, "/operations?view=technical");
}

/** For API clients; the browser signs out through POST with `intent=signout`. */
export async function DELETE(request: Request): Promise<NextResponse> {
  (await cookies()).delete(SESSION_COOKIE);
  return back(request, "/operations");
}
