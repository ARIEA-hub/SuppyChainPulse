/**
 * The sign-in gate for deployments. Off unless `REQUIRE_SIGN_IN=1`. See lib/auth/gate.ts.
 *
 * This decides only whether a request gets in. What a signed-in profile may then do is still checked
 * by each route, so removing this file would loosen reading, not authority.
 */
import { NextResponse, type NextRequest } from "next/server";
import { gateDecision, isSignInRequired } from "@/lib/auth/gate";
import { loadAuthConfig, readSession, SESSION_COOKIE } from "@/lib/auth/session";

export function proxy(request: NextRequest): NextResponse {
  const required = isSignInRequired(process.env);
  if (!required) return NextResponse.next();

  const signedIn = readSession(request.cookies.get(SESSION_COOKIE)?.value, loadAuthConfig()).ok;
  const decision = gateDecision(request.nextUrl.pathname, { required, signedIn });
  if (decision === "allow") return NextResponse.next();
  if (decision === "refuse") return NextResponse.json({ error: "Sign in required." }, { status: 401 });

  const login = request.nextUrl.clone();
  login.pathname = "/login";
  login.search = "";
  return NextResponse.redirect(login, { status: 307 });
}

export const config = {
  // Static assets carry no data and the sign-in page needs them.
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
