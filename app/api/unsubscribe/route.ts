import type { NextRequest } from "next/server";
import { getPool } from "@/lib/db/pool";
import { handleUnsubscribeGet, handleUnsubscribePost } from "@/lib/outreach/unsubscribe-handler";

/** One-click (RFC 8058) and confirm-page unsubscribes. See lib/outreach/unsubscribe-handler.ts. */
export async function POST(request: NextRequest): Promise<Response> {
  return handleUnsubscribePost(request, getPool());
}

export function GET(request: NextRequest): Response {
  return handleUnsubscribeGet(request);
}
