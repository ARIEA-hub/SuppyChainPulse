import type { NextRequest } from "next/server";
import { getPool } from "@/lib/db/pool";
import { handleFeedbackWebhook } from "@/lib/outreach/feedback-handler";

/** Bounce and complaint webhooks. See lib/outreach/feedback-handler.ts for the authentication rules. */
export async function POST(
  request: NextRequest,
  context: RouteContext<"/api/outreach/feedback/[provider]">,
): Promise<Response> {
  const { provider } = await context.params;
  return handleFeedbackWebhook(request, provider, { pool: getPool() });
}
