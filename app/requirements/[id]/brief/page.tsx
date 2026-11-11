/**
 * The research brief: what the pending messages claim, and what stands behind each claim.
 * Reading this page never calls a register; the button does, and says so.
 */
import { cookies } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import { can, loadAuthConfig, readSession, SESSION_COOKIE } from "@/lib/auth/session";
import { getPool } from "@/lib/db/pool";
import { loadBrief } from "@/lib/research/brief";
import type { ClaimStatus } from "@/lib/research/types";

export const dynamic = "force-dynamic";
export const metadata = { title: "Research brief · SupplyChainPulse" };

const STATUS: Record<ClaimStatus, { label: string; style: string }> = {
  verified: { label: "Verified", style: "border-emerald-500/40 text-emerald-600" },
  conflict: { label: "Conflict", style: "border-red-500/50 text-red-600" },
  stale: { label: "Out of date", style: "border-amber-500/50 text-amber-600" },
  unverified: { label: "Nothing to check against", style: "border-sky-500/40 text-sky-600" },
  could_not_check: { label: "Could not check", style: "border-amber-500/50 text-amber-600" },
};

export default async function BriefPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  const query = await searchParams;
  const session = readSession((await cookies()).get(SESSION_COOKIE)?.value, loadAuthConfig());
  const mayVerify = session.ok && (can(session.operator, "approve_intimation") || can(session.operator, "source_requirement"));

  const brief = await loadBrief(getPool(), id);
  if (brief === null) notFound();
  const done = typeof query.done === "string" ? query.done : null;
  const error = typeof query.error === "string" ? query.error : null;

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-6">
      <p className="text-[11px] uppercase tracking-wider text-muted-foreground">
        <Link href={`/requirements/${id}`} className="hover:underline">
          Back to requirement
        </Link>
      </p>
      <h1 className="mt-1 text-xl font-semibold tracking-tight">Research brief: {brief.label}</h1>
      <p className="mt-2 text-[13px]">{brief.headline}</p>

      {done && <p className="mt-3 rounded border border-emerald-500/40 p-2 text-[12px]">{done}</p>}
      {error && <p className="mt-3 rounded border border-red-500/50 p-2 text-[12px]">{error}</p>}

      {brief.rule && (
        <p className="mt-3 text-[12px] text-muted-foreground">
          Rule: <span className="font-medium text-foreground">{brief.rule.title}</span> ({brief.rule.code}
          {brief.rule.enforcementDate && `, in force ${brief.rule.enforcementDate}`})
        </p>
      )}
      <p className="mt-1 text-[12px] text-muted-foreground">
        Register last consulted: {brief.registerCheckedAt ?? "never"}
        {brief.registerCheckStale && " — out of date"}
      </p>

      {mayVerify && (
        <form action="/api/research/verify" method="post" className="mt-3">
          <input type="hidden" name="requirementId" value={id} />
          <button type="submit" className="rounded border px-3 py-1.5 text-[12px] hover:bg-muted">
            Re-check against the registers (contacts government services)
          </button>
        </form>
      )}

      <h2 className="mt-6 text-sm font-semibold">Claims in the pending messages</h2>
      <ul className="mt-2 space-y-2">
        {brief.claims.map((claim) => (
          <li key={`${claim.layer}:${claim.claimKey}`} className={`rounded border p-3 text-[12px] ${STATUS[claim.status].style.split(" ")[0]}`}>
            <span className={`font-medium ${STATUS[claim.status].style.split(" ")[1]}`}>{STATUS[claim.status].label}</span>
            <span className="ml-2 text-[11px] text-muted-foreground">
              {claim.layer === "register" ? "against the issuing register" : "against our records"}
              {claim.drafts > 1 && ` · ${claim.drafts} drafts`}
            </span>
            <p className="mt-1">{claim.text}</p>
            {claim.detail && <p className="mt-1 text-muted-foreground">{claim.detail}</p>}
          </li>
        ))}
        {brief.claims.length === 0 && <li className="text-[12px] text-muted-foreground">None.</li>}
      </ul>

      {brief.source && (
        <>
          <h2 className="mt-6 text-sm font-semibold">Issuing source</h2>
          <p className="mt-1 text-[12px]">{brief.source.summary}</p>
        </>
      )}

      <h2 className="mt-6 text-sm font-semibold">Before sending</h2>
      <ul className="mt-1 list-disc space-y-1 pl-5 text-[12px]">
        {brief.actions.map((action) => (
          <li key={action}>{action}</li>
        ))}
      </ul>
      <p className="mt-6 text-[11px] text-muted-foreground">
        Credible is not correct: a source rating says how much weight an unchecked claim deserves, never that a claim is true.
      </p>
    </div>
  );
}
