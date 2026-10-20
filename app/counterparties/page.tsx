/**
 * The counterparty register: who we trade with, how well they are identified, and whether we can
 * actually deliver to them.
 *
 * The two columns that matter are the ones usually missing from a supplier list: how strong the
 * identification is, and how many of their addresses are precise enough to route to. A supplier
 * with a GSTIN that passes its check digit and a surveyed gate is a different proposition from one
 * with a typed name and a postcode, and the list says which is which.
 */
import Link from "next/link";
import { listCounterparties } from "@/lib/counterparties/store";
import { getPool } from "@/lib/db/pool";
import { can, isAuthConfigured, loadAuthConfig, readSession, SESSION_COOKIE } from "@/lib/auth/session";
import { cookies } from "next/headers";

export const dynamic = "force-dynamic";
export const metadata = { title: "Counterparties · SupplyChainPulse" };

const CONFIDENCE_LABEL: Record<string, string> = {
  checksum: "check digit passes",
  format: "format only",
  verified: "verified with the register",
};

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default async function CounterpartiesPage() {
  const session = readSession((await cookies()).get(SESSION_COOKIE)?.value, loadAuthConfig());
  const signedIn = session.ok;
  const mayAdd = session.ok && can(session.operator, "enter_data");

  let rows: Awaited<ReturnType<typeof listCounterparties>> = [];
  let failure: string | null = null;
  try {
    rows = await listCounterparties(getPool());
  } catch (error) {
    failure = describe(error);
  }

  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Counterparties</p>
          <h1 className="mt-1 text-xl font-semibold tracking-tight">Who we trade with</h1>
          <p className="mt-2 text-[13px] text-muted-foreground">
            Suppliers, customers, logistics providers and our own sites — with how strongly each is
            identified and whether their addresses are precise enough to deliver to.
          </p>
        </div>
        {mayAdd ? (
          <Link
            href="/counterparties/new"
            className="shrink-0 rounded bg-foreground px-3 py-1.5 text-[13px] text-background"
          >
            Add counterparty
          </Link>
        ) : (
          isAuthConfigured(loadAuthConfig()) && (
            <Link href="/login" className="shrink-0 rounded border px-3 py-1.5 text-[13px] hover:bg-muted">
              Sign in to add
            </Link>
          )
        )}
      </div>

      {failure !== null ? (
        <div className="mt-5 rounded border border-amber-500/40 bg-amber-500/5 p-4">
          <p className="text-[13px]">
            Could not read the register. If migration 0015 has not been applied, run{" "}
            <code className="font-mono">npm run db:migrate</code>.
          </p>
          <pre className="mt-2 overflow-x-auto rounded border bg-muted/50 p-2 font-mono text-[11px]">{failure}</pre>
        </div>
      ) : rows.length === 0 ? (
        <p className="mt-6 rounded border border-dashed p-6 text-center text-[13px] text-muted-foreground">
          No counterparties recorded yet.
          {signedIn ? " Add the first one to start building the register." : " Sign in to add the first one."}
        </p>
      ) : (
        <ul className="mt-5 space-y-2">
          {rows.map((row) => (
            <li key={row.id} className="rounded-lg border bg-card p-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-sm font-semibold tracking-tight">
                  {row.legalName}
                  {row.tradingName !== null && (
                    <span className="ml-2 font-normal text-muted-foreground">trading as {row.tradingName}</span>
                  )}
                </h2>
                <span className="rounded-full border px-2 py-0.5 text-[10px] text-muted-foreground">
                  {row.role.replace(/_/g, " ")} · {row.countryCode}
                </span>
              </div>

              <dl className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-[11px]">
                <div className="flex items-baseline gap-1.5">
                  <dt className="text-muted-foreground">Identifiers</dt>
                  <dd className="font-medium">
                    {row.identifierCount}
                    {row.bestConfidence !== null && ` · ${CONFIDENCE_LABEL[row.bestConfidence]}`}
                  </dd>
                </div>
                {row.invalidIdentifierCount > 0 && (
                  <div className="flex items-baseline gap-1.5">
                    <dt className="text-muted-foreground">Invalid</dt>
                    <dd className="font-medium text-red-600">{row.invalidIdentifierCount}</dd>
                  </div>
                )}
                <div className="flex items-baseline gap-1.5">
                  <dt className="text-muted-foreground">Addresses</dt>
                  <dd className="font-medium">
                    {row.placeCount}
                    {row.placeCount > 0 && (
                      <span className={row.deliverablePlaceCount === 0 ? " text-amber-600" : " text-emerald-600"}>
                        {" "}
                        · {row.deliverablePlaceCount} precise enough to deliver to
                      </span>
                    )}
                  </dd>
                </div>
              </dl>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
