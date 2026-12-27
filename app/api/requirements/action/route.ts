/**
 * The two decisions a person makes about sourcing: go and look, and whether to write to a supplier.
 *
 * Form posts rather than fetch calls, so the buttons work without client JavaScript and the
 * `sameSite: "strict"` session cookie does the work of stopping another site posting them.
 *
 * Approval is checked twice over: this route refuses a profile without `approve_intimation`, and
 * the database refuses any approval for a counterparty with no current clear screening result. The
 * second check is the one that counts — it holds even if this file is wrong.
 */
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { can, loadAuthConfig, readSession, SESSION_COOKIE } from "@/lib/auth/session";
import { getPool } from "@/lib/db/pool";
import { consoleLogger } from "@/lib/logger";
import { publicReason } from "@/lib/http/public-error";
import { decideIntimation } from "@/lib/suppliers/requirements";
import { sourceRequirement } from "@/lib/suppliers/sourcing";

export const dynamic = "force-dynamic";

function back(request: Request, requirementId: string, params: Record<string, string>): NextResponse {
  const url = new URL(`/requirements/${requirementId}`, request.url);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return NextResponse.redirect(url, { status: 303 });
}

export async function POST(request: Request): Promise<NextResponse> {
  const session = readSession((await cookies()).get(SESSION_COOKIE)?.value, loadAuthConfig());
  if (!session.ok) return NextResponse.redirect(new URL("/login", request.url), { status: 303 });

  const form = await request.formData();
  const action = String(form.get("action") ?? "");
  const requirementId = String(form.get("requirementId") ?? "");
  const operator = session.operator.name;
  const role = session.operator.role.replace(/_/g, " ");

  try {
    if (action === "source") {
      if (!can(session.operator, "source_requirement")) {
        return back(request, requirementId, { error: `Your profile (${role}) cannot source requirements.` });
      }
      const result = await sourceRequirement(getPool(), requirementId);
      const blocked =
        result.blockedByScreening > 0
          ? ` ${result.blockedByScreening} could not be written to until screened.`
          : "";
      return back(request, requirementId, {
        done:
          `Assessed ${result.assessed} supplier(s): ${result.direct} direct, ${result.adaptable} adaptable, ` +
          `${result.integrable} integrable. ${result.intimationsDrafted} intimation(s) drafted.${blocked}`,
      });
    }

    if (action === "approve-intimation" || action === "withhold-intimation") {
      if (!can(session.operator, "approve_intimation")) {
        return back(request, requirementId, { error: `Your profile (${role}) cannot decide intimations.` });
      }
      const intimationId = String(form.get("intimationId") ?? "");
      const decision = action === "approve-intimation" ? "approved" : "withheld";
      // The checkbox is the approver's explicit act; the library still refuses it without a reason.
      const overrideConflicts = decision === "approved" && form.get("override") === "on";
      await decideIntimation(getPool(), intimationId, decision, operator, String(form.get("reason") ?? ""), {
        overrideConflicts,
      });
      consoleLogger.info("Intimation decided", { operator, intimationId, decision, overrideConflicts });
      return back(request, requirementId, { done: `Intimation ${decision} by ${operator}.` });
    }

    return back(request, requirementId, { error: `Unknown action ${action}` });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    consoleLogger.warn("Requirement action failed", { operator, action, reason });
    return back(request, requirementId, { error: publicReason(error) });
  }
}
