/**
 * Safe-to-say submissions. Built and switched OFF: until SAFE_TO_SAY_ENABLED=1 every request is a 404,
 * because ADR 0001 requires a lawyer's review before this ships (docs/SAFE_TO_SAY.md).
 *
 * Deliberately logs nothing that identifies who reported. A name is stored only if the person ticked
 * the box, in a separate table.
 */
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { loadAuthConfig, readSession, SESSION_COOKIE } from "@/lib/auth/session";
import { getPool } from "@/lib/db/pool";
import {
  LAWFUL_ALTERNATIVES,
  SAFE_TO_SAY_CATEGORIES,
  isSafeToSayEnabled,
  type LawfulAlternative,
  type SafeToSayCategory,
} from "@/lib/safe-to-say/guidance";
import { eraseReport, submitReport, withdrawConsent } from "@/lib/safe-to-say/reports";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: Request): Promise<NextResponse> {
  if (!isSafeToSayEnabled()) return new NextResponse("Not found", { status: 404 });

  const session = readSession((await cookies()).get(SESSION_COOKIE)?.value, loadAuthConfig());
  if (!session.ok) return NextResponse.redirect(new URL("/login", request.url), { status: 303 });

  const form = await request.formData();
  const action = String(form.get("action") ?? "");
  const back = (params: Record<string, string>) => {
    const url = new URL("/safe-to-say", request.url);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return NextResponse.redirect(url, { status: 303 });
  };

  try {
    if (action === "submit") {
      const category = String(form.get("category") ?? "") as SafeToSayCategory;
      const lawfulAlternative = String(form.get("lawful_alternative") ?? "") as LawfulAlternative;
      const outcome = String(form.get("outcome") ?? "unknown");
      if (!SAFE_TO_SAY_CATEGORIES.includes(category) || !LAWFUL_ALTERNATIVES.includes(lawfulAlternative) || !["resolved", "open", "unknown"].includes(outcome)) {
        return back({ error: "Please choose from the lists." });
      }
      const keepName = form.get("keep_name") === "on";
      const { reportKey } = await submitReport(getPool(), {
        category,
        lawfulAlternative,
        outcome: outcome as "resolved" | "open" | "unknown",
        keepName,
        trainingConsent: form.get("training_consent") === "on",
        reporter: keepName ? session.operator.name : undefined,
      });
      return back({ done: "submitted", code: reportKey, category });
    }

    const code = String(form.get("code") ?? "").trim();
    if (!UUID.test(code)) return back({ error: "That report code is not in the right form." });

    if (action === "withdraw") {
      const found = await withdrawConsent(getPool(), code);
      return back(found ? { done: "withdrawn" } : { error: "No report has that code." });
    }
    if (action === "erase") {
      const found = await eraseReport(getPool(), code);
      return back(found ? { done: "erased" } : { error: "No report has that code." });
    }
    return back({ error: "Unknown action." });
  } catch {
    // The reason is not echoed or logged: nothing about a report should leak through an error.
    return back({ error: "That could not be saved. Please try again." });
  }
}
