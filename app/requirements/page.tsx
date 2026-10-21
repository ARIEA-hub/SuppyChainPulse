/**
 * The requirements register.
 *
 * Ordered by what is closest to being needed, and showing whether anybody can actually supply it.
 * A requirement with a date and no direct supplier is the one worth looking at this morning, which
 * is why those two facts sit next to each other rather than on separate screens.
 */
import { cookies } from "next/headers";
import Link from "next/link";
import { can, loadAuthConfig, readSession, SESSION_COOKIE } from "@/lib/auth/session";
import { getPool } from "@/lib/db/pool";
import { listRequirements } from "@/lib/suppliers/requirements";

export const dynamic = "force-dynamic";
export const metadata = { title: "Requirements · SupplyChainPulse" };

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function daysUntil(date: string | null): number | null {
  if (date === null) return null;
  return Math.round((new Date(`${date}T00:00:00Z`).getTime() - Date.now()) / 86_400_000);
}

export default async function RequirementsPage() {
  const session = readSession((await cookies()).get(SESSION_COOKIE)?.value, loadAuthConfig());
  const mayAdd = session.ok && can(session.operator, "enter_data");

  let rows: Awaited<ReturnType<typeof listRequirements>> = [];
  let failure: string | null = null;
  try {
    rows = await listRequirements(getPool());
  } catch (error) {
    failure = describe(error);
  }

  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Requirements</p>
          <h1 className="mt-1 text-xl font-semibold tracking-tight">What we need, and who could make it</h1>
          <p className="mt-2 text-[13px] text-muted-foreground">
            Each requirement is matched against what suppliers can actually produce — including those who
            would have to change something to do it.
          </p>
        </div>
        {mayAdd && (
          <Link
            href="/requirements/new"
            className="shrink-0 rounded bg-foreground px-3 py-1.5 text-[13px] text-background"
          >
            Add requirement
          </Link>
        )}
      </div>

      {failure !== null ? (
        <div className="mt-5 rounded border border-amber-500/40 bg-amber-500/5 p-4">
          <p className="text-[13px]">
            Could not read the register. If migration 0020 has not been applied, run{" "}
            <code className="font-mono">npm run db:migrate</code>.
          </p>
          <pre className="mt-2 overflow-x-auto rounded border bg-muted/50 p-2 font-mono text-[11px]">{failure}</pre>
        </div>
      ) : rows.length === 0 ? (
        <p className="mt-6 rounded border border-dashed p-6 text-center text-[13px] text-muted-foreground">
          Nothing recorded yet.
          {mayAdd ? " Add a requirement to see who could supply it." : " Sign in with a data entry profile to add one."}
        </p>
      ) : (
        <ul className="mt-5 space-y-2">
          {rows.map((row) => {
            const days = daysUntil(row.neededBy);
            const noSupply = row.direct === 0 && row.adaptable === 0 && row.integrable === 0;
            return (
              <li key={row.id} className="rounded-lg border bg-card p-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h2 className="text-sm font-semibold tracking-tight">
                    <Link href={`/requirements/${row.id}`} className="hover:underline">
                      {row.label}
                    </Link>
                  </h2>
                  <span className="rounded-full border px-2 py-0.5 text-[10px] text-muted-foreground">
                    {row.status}
                  </span>
                </div>

                {row.drivenByTitle !== null && (
                  <p className="mt-1 text-[12px] text-muted-foreground">
                    Driven by <span className="font-medium">{row.drivenBy}</span> — {row.drivenByTitle}
                    {row.enforcementDate !== null && `, in force ${row.enforcementDate}`}
                  </p>
                )}

                <dl className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-[11px]">
                  {row.quantityUnits !== null && (
                    <div className="flex items-baseline gap-1.5">
                      <dt className="text-muted-foreground">Quantity</dt>
                      <dd className="font-medium">{row.quantityUnits.toLocaleString()}</dd>
                    </div>
                  )}
                  {row.neededBy !== null && (
                    <div className="flex items-baseline gap-1.5">
                      <dt className="text-muted-foreground">Needed by</dt>
                      <dd className={`font-medium ${days !== null && days < 30 ? "text-amber-600" : ""}`}>
                        {row.neededBy}
                        {days !== null && ` · ${days} days`}
                      </dd>
                    </div>
                  )}
                  <div className="flex items-baseline gap-1.5">
                    <dt className="text-muted-foreground">Supply</dt>
                    <dd className={`font-medium ${noSupply ? "text-amber-600" : ""}`}>
                      {noSupply
                        ? row.status === "open"
                          ? "not assessed yet"
                          : "nobody found"
                        : `${row.direct} direct · ${row.adaptable} adaptable · ${row.integrable} integrable`}
                    </dd>
                  </div>
                  {row.draftedIntimations > 0 && (
                    <div className="flex items-baseline gap-1.5">
                      <dt className="text-muted-foreground">Awaiting a decision</dt>
                      <dd className="font-medium">{row.draftedIntimations} draft(s)</dd>
                    </div>
                  )}
                </dl>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
