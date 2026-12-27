/**
 * The operator control surface: the accountable acts, performed as the signed-in operator.
 *
 * Every action here maps onto a function that already refuses to run anonymously —
 * `approve_calibration` demands an approver, `recordManualScreening` demands a decider and a written
 * reason. That is the whole design: the web layer supplies identity, the database still enforces the
 * rule. Nothing here can write an unattributed decision even if this file is wrong.
 *
 * Form posts, not fetch calls, so the controls work without client JavaScript. The session cookie is
 * `sameSite: "strict"`, which is what stops another site from posting these on an operator's behalf.
 */
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { can, loadAuthConfig, readSession, SESSION_COOKIE, type Capability } from "@/lib/auth/session";
import { recordManualScreening, screenStaleContractors } from "@/lib/compliance/sanctions-gate";
import { getPool } from "@/lib/db/pool";
import { consoleLogger } from "@/lib/logger";
import { publicReason } from "@/lib/http/public-error";
import { approveCalibration, rejectCalibration } from "@/lib/pipeline/calibrations";

function redirect(request: Request, params: Record<string, string>): NextResponse {
  const url = new URL("/operations", request.url);
  url.searchParams.set("view", "technical");
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return NextResponse.redirect(url, { status: 303 });
}

export async function POST(request: Request): Promise<NextResponse> {
  const store = await cookies();
  const session = readSession(store.get(SESSION_COOKIE)?.value, loadAuthConfig());
  if (!session.ok) {
    return NextResponse.redirect(new URL("/login", request.url), { status: 303 });
  }
  const operator = session.operator.name;

  const form = await request.formData();
  const action = String(form.get("action") ?? "");

  // Authority is checked here, once, before anything happens. Hiding a control in the UI is a
  // courtesy to the reader; this is the part that actually stops it.
  const required: Record<string, Capability> = {
    "approve-calibration": "approve_calibration",
    "reject-calibration": "approve_calibration",
    "screen-stale": "run_screening",
    "clear-review": "clear_review",
  };
  const capability = required[action];
  if (capability !== undefined && !can(session.operator, capability)) {
    consoleLogger.warn("Operator action refused: insufficient authority", {
      operator,
      role: session.operator.role,
      action,
    });
    return redirect(request, {
      error: `Your profile (${session.operator.role.replace(/_/g, " ")}) cannot ${action.replace(/-/g, " ")}.`,
    });
  }

  const pool = getPool();

  try {
    switch (action) {
      case "approve-calibration": {
        const id = String(form.get("calibrationId") ?? "");
        const record = await approveCalibration(pool, id, operator, String(form.get("note") ?? "") || undefined);
        consoleLogger.info("Calibration approved", { operator, calibrationId: record.id });
        return redirect(request, { done: `Calibration approved by ${operator}.` });
      }

      case "reject-calibration": {
        const id = String(form.get("calibrationId") ?? "");
        const note = String(form.get("note") ?? "");
        await rejectCalibration(pool, id, operator, note || undefined);
        return redirect(request, { done: `Calibration rejected by ${operator}.` });
      }

      case "screen-stale": {
        const results = await screenStaleContractors(pool, { decidedBy: operator });
        const blocked = results.filter((result) => result.decision !== "clear").length;
        consoleLogger.info("Screening run from the console", { operator, screened: results.length, blocked });
        return redirect(request, {
          done: `Screened ${results.length} contractor(s); ${blocked} need a decision.`,
        });
      }

      case "clear-review": {
        const contractorId = String(form.get("contractorId") ?? "");
        const note = String(form.get("note") ?? "");
        // The database refuses a cleared review without a reason, so refuse it here with a readable
        // message rather than letting the constraint produce a stack trace.
        if (note.trim() === "") {
          return redirect(request, { error: "Clearing a review requires a written reason." });
        }
        await recordManualScreening(pool, { contractorId, decision: "clear", decidedBy: operator, note });
        return redirect(request, { done: `Review cleared by ${operator}.` });
      }

      default:
        return redirect(request, { error: `Unknown action ${action}` });
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    consoleLogger.warn("Operator action failed", { operator, action, reason });
    return redirect(request, { error: publicReason(error) });
  }
}
