/**
 * Liveness and readiness for the container and for whatever runs it.
 *
 * It reports the database, because a web process that is serving pages while unable to read the
 * pipeline is not healthy in any sense that matters here — it would render "cannot read the current
 * state" to every operator while a load balancer kept sending it traffic.
 *
 * Deliberately says little: status, which checks passed, and the version. No connection strings, no
 * error details beyond a short reason, no counts. A health endpoint is usually the most exposed
 * route in a deployment, so it is not a place to describe the inside of the system.
 */
import { NextResponse } from "next/server";
import { getPool } from "@/lib/db/pool";

export const dynamic = "force-dynamic";

const STARTED_AT = Date.now();

export async function GET(): Promise<NextResponse> {
  const checks: Record<string, "ok" | "failed"> = { server: "ok", database: "failed" };

  try {
    await getPool().query("SELECT 1");
    checks.database = "ok";
  } catch {
    // Reason deliberately not surfaced: it would leak host names and credentials shapes.
  }

  const healthy = Object.values(checks).every((state) => state === "ok");
  return NextResponse.json(
    {
      status: healthy ? "ok" : "degraded",
      checks,
      uptimeSeconds: Math.round((Date.now() - STARTED_AT) / 1000),
    },
    { status: healthy ? 200 : 503, headers: { "cache-control": "no-store" } },
  );
}
