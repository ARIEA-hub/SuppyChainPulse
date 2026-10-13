/**
 * HTTP behaviour of the unsubscribe endpoint, kept out of the route file so it can be tested with a
 * plain `Request` against a test database.
 *
 *   POST /api/unsubscribe?token=...   body "List-Unsubscribe=One-Click"  -> RFC 8058 one-click (mail
 *                                     clients). Answers 200 with no redirect, as RFC 8058 expects.
 *   POST /api/unsubscribe             form field `token` (the confirm page) -> 303 back to the page.
 *   GET  /api/unsubscribe?token=...   never unsubscribes: link scanners and prefetchers issue GETs.
 *                                     Redirects to the human confirm page instead.
 *
 * Nothing but the token is asked for: CAN-SPAM forbids requiring more than a reply email or a visit to
 * a single web page, and forbids asking for any information beyond the address and preferences.
 */
import type { Pool } from "pg";
import { isUnsubscribeToken, unsubscribeByToken } from "@/lib/outreach/compliance";

async function readForm(request: Request): Promise<URLSearchParams | FormData | null> {
  const type = request.headers.get("content-type") ?? "";
  try {
    if (type.includes("multipart/form-data")) return await request.formData();
    return new URLSearchParams(await request.text());
  } catch {
    return null;
  }
}

export async function handleUnsubscribePost(request: Request, pool: Pool): Promise<Response> {
  const url = new URL(request.url);
  const form = await readForm(request);
  const oneClick = form?.get("List-Unsubscribe") === "One-Click";
  const token = url.searchParams.get("token") ?? (form?.get("token") as string | null) ?? null;

  if (!isUnsubscribeToken(token)) {
    return oneClick
      ? new Response("Invalid unsubscribe link.", { status: 400 })
      : Response.redirect(new URL("/unsubscribe?status=invalid", url), 303);
  }

  const outcome = await unsubscribeByToken(pool, token, oneClick ? "one_click" : "web_form");
  if (oneClick) {
    return outcome === "unknown_token"
      ? new Response("Unknown unsubscribe link.", { status: 404 })
      : new Response("You have been unsubscribed.", { status: 200 });
  }
  const status = outcome === "unknown_token" ? "invalid" : "done";
  return Response.redirect(new URL(`/unsubscribe?status=${status}`, url), 303);
}

export function handleUnsubscribeGet(request: Request): Response {
  const url = new URL(request.url);
  const token = url.searchParams.get("token");
  const target = isUnsubscribeToken(token)
    ? `/unsubscribe?token=${encodeURIComponent(token)}`
    : "/unsubscribe?status=invalid";
  return Response.redirect(new URL(target, url), 303);
}
