/**
 * Re-check a requirement's claims against the live registers and record what was found.
 *
 * This is the one research action that calls out to government services and writes to the ledger, so
 * it only runs on an explicit form post by a signed-in profile that may source or decide — never on
 * viewing a page. Same-site strict cookie, as for the other requirement actions.
 */
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { can, loadAuthConfig, readSession, SESSION_COOKIE } from "@/lib/auth/session";
import { getPool } from "@/lib/db/pool";
import { consoleLogger } from "@/lib/logger";
import { publicReason } from "@/lib/http/public-error";
import { createRegisterLookup } from "@/lib/research/registers";
import { verifyRequirement } from "@/lib/research/verify";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<NextResponse> {
  const session = readSession((await cookies()).get(SESSION_COOKIE)?.value, loadAuthConfig());
  if (!session.ok) return NextResponse.redirect(new URL("/login", request.url), { status: 303 });

  const form = await request.formData();
  const requirementId = String(form.get("requirementId") ?? "");
  const back = (params: Record<string, string>) => {
    const url = new URL(`/requirements/${encodeURIComponent(requirementId)}/brief`, request.url);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return NextResponse.redirect(url, { status: 303 });
  };

  if (!can(session.operator, "approve_intimation") && !can(session.operator, "source_requirement")) {
    return back({ error: `Your profile (${session.operator.role.replace(/_/g, " ")}) cannot run verification.` });
  }
  try {
    const result = await verifyRequirement(getPool(), requirementId, {
      lookup: createRegisterLookup(),
      checkedBy: session.operator.name,
    });
    if (result === null) return back({ error: "No such requirement." });
    consoleLogger.info("Claims verified", { operator: session.operator.name, requirementId, checks: result.recorded });
    return back({ done: `Recorded ${result.recorded} check(s).` });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    consoleLogger.warn("Verification failed", { operator: session.operator.name, requirementId, reason });
    return back({ error: publicReason(error) });
  }
}
