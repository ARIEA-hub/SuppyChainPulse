/**
 * One requirement, and who could supply it.
 *
 * The ordering is the argument: direct first, then adaptable by lead time. In a shortage the useful
 * question is not who fits best but who can ship soonest, and a one-week grade substitution beats a
 * sixteen-week certification audit even though the second supplier looks closer on paper.
 *
 * Each option shows **what would have to change**, not a score. A buyer ringing a supplier needs the
 * sentence "your 316L would do, it is a safe substitution for 316", not "0.83".
 */
import { cookies } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import { after } from "next/server";
import { can, loadAuthConfig, readSession, SESSION_COOKIE } from "@/lib/auth/session";
import { recordSupplyOptions } from "@/lib/collect/surfaces";
import { getPool } from "@/lib/db/pool";
import { getRequirement, type SupplyOption } from "@/lib/suppliers/requirements";

export const dynamic = "force-dynamic";
export const metadata = { title: "Requirement · SupplyChainPulse" };

const VERDICT_STYLE: Record<string, { label: string; ring: string; dot: string }> = {
  direct: { label: "Can make it today", ring: "border-emerald-500/40", dot: "bg-emerald-500" },
  adaptable: { label: "Could, with a change", ring: "border-sky-500/40", dot: "bg-sky-500" },
  integrable: { label: "Could integrate it", ring: "border-violet-500/40", dot: "bg-violet-500" },
  indeterminate: { label: "Unknown — worth asking", ring: "border-amber-500/40", dot: "bg-amber-500" },
};

function Option({
  option,
  requirementId,
  mayDecide,
}: {
  option: SupplyOption;
  requirementId: string;
  mayDecide: boolean;
}) {
  const style = VERDICT_STYLE[option.verdict] ?? VERDICT_STYLE.indeterminate;
  const changes = option.gaps.filter((gap) => gap.gapType !== "within_envelope");

  return (
    <article className={`rounded-lg border ${style.ring} bg-card p-4`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold tracking-tight">
          <span className={`inline-block size-2 rounded-full ${style.dot}`} aria-hidden />
          {option.supplier}
        </h3>
        <span className="text-[11px] text-muted-foreground">
          {style.label}
          {option.leadTimeWeeks !== null && option.leadTimeWeeks > 0 && ` · about ${option.leadTimeWeeks} weeks`}
        </span>
      </div>

      {changes.length > 0 && (
        <ul className="mt-3 space-y-1.5">
          {changes.map((gap) => (
            <li key={gap.key} className="text-[12px]">
              <span className="font-medium">{gap.label}:</span> {gap.adaptation}
              <span className="ml-1 text-[11px] text-muted-foreground">
                (needs {gap.required}, offers {gap.offered})
              </span>
            </li>
          ))}
        </ul>
      )}

      {option.intimation !== null && (
        <details className="mt-3 rounded border bg-muted/30 p-3">
          <summary className="cursor-pointer text-[12px] font-medium">
            Drafted message — {option.intimation.status}
            {option.intimation.approvedBy !== null && ` by ${option.intimation.approvedBy}`}
          </summary>
          <p className="mt-2 text-[12px] font-medium">{option.intimation.subject}</p>
          <p className="mt-1 whitespace-pre-wrap text-[12px] text-muted-foreground">{option.intimation.body}</p>
          {option.intimation.approvalReason !== null && (
            <p className="mt-2 text-[11px]">Approved because: {option.intimation.approvalReason}</p>
          )}
          {option.intimation.withheldReason !== null && (
            <p className="mt-2 text-[11px]">Withheld: {option.intimation.withheldReason}</p>
          )}

          {mayDecide && option.intimation.status === "drafted" && (
            <div className="mt-3 flex flex-wrap items-end gap-2">
              <form method="post" action="/api/requirements/action">
                <input type="hidden" name="action" value="approve-intimation" />
                <input type="hidden" name="requirementId" value={requirementId} />
                <input type="hidden" name="intimationId" value={option.intimation.id} />
                <label className="text-[11px] text-muted-foreground">
                  Reason (optional)
                  <input name="reason" className="ml-2 w-44 rounded border bg-background px-2 py-1 text-[11px]" />
                </label>
                <label className="ml-2 text-[11px] text-muted-foreground">
                  <input type="checkbox" name="override" className="mr-1" />
                  Approve despite a conflict (reason required, recorded)
                </label>
                <button type="submit" className="ml-2 rounded border px-3 py-1.5 text-[12px] hover:bg-muted">
                  Approve
                </button>
              </form>
              <form method="post" action="/api/requirements/action" className="flex items-end gap-2">
                <input type="hidden" name="action" value="withhold-intimation" />
                <input type="hidden" name="requirementId" value={requirementId} />
                <input type="hidden" name="intimationId" value={option.intimation.id} />
                <label className="text-[11px] text-muted-foreground">
                  Reason
                  <input
                    name="reason"
                    required
                    className="ml-2 w-56 rounded border bg-background px-2 py-1 text-[11px]"
                  />
                </label>
                <button type="submit" className="rounded border px-3 py-1.5 text-[12px] hover:bg-muted">
                  Withhold
                </button>
              </form>
            </div>
          )}
        </details>
      )}
    </article>
  );
}

export default async function RequirementPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { id } = await params;
  const query = await searchParams;
  const session = readSession((await cookies()).get(SESSION_COOKIE)?.value, loadAuthConfig());
  const maySource = session.ok && can(session.operator, "source_requirement");
  const mayDecide = session.ok && can(session.operator, "approve_intimation");

  const requirement = await getRequirement(getPool(), id);
  if (requirement === null) notFound();

  // Record what a signed-in profile was shown, in the order shown (migration 0031). After the
  // response, so it never delays the page; a failure to record is logged and nothing else.
  if (session.ok && requirement.options.length > 0) {
    const viewer = session.operator.name;
    after(() => recordSupplyOptions(getPool(), requirement.options, viewer));
  }

  const done = typeof query.done === "string" ? query.done : null;
  const error = typeof query.error === "string" ? query.error : null;

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-6">
      <p className="text-[11px] uppercase tracking-wider text-muted-foreground">
        <Link href="/requirements" className="hover:underline">
          Requirements
        </Link>
      </p>
      <h1 className="mt-1 text-xl font-semibold tracking-tight">{requirement.label}</h1>
      <p className="mt-1 text-[12px]">
        <Link href={`/requirements/${id}/brief`} className="underline">
          Check the claims in the drafts (research brief)
        </Link>
      </p>
      {requirement.description !== null && (
        <p className="mt-2 text-[13px] text-muted-foreground">{requirement.description}</p>
      )}

      {requirement.drivenByTitle !== null && (
        <p className="mt-2 rounded border border-sky-500/40 bg-sky-500/5 p-3 text-[12px]">
          Driven by <span className="font-medium">{requirement.drivenBy}</span> — {requirement.drivenByTitle}
          {requirement.enforcementDate !== null && `, in force ${requirement.enforcementDate}`}. A deadline
          moves the whole market at once, so suppliers told early can prepare capacity rather than compete
          for it.
        </p>
      )}

      <dl className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-[11px]">
        {requirement.quantityUnits !== null && (
          <div className="flex items-baseline gap-1.5">
            <dt className="text-muted-foreground">Quantity</dt>
            <dd className="font-medium">{requirement.quantityUnits.toLocaleString()}</dd>
          </div>
        )}
        {requirement.neededBy !== null && (
          <div className="flex items-baseline gap-1.5">
            <dt className="text-muted-foreground">Needed by</dt>
            <dd className="font-medium">{requirement.neededBy}</dd>
          </div>
        )}
        <div className="flex items-baseline gap-1.5">
          <dt className="text-muted-foreground">Status</dt>
          <dd className="font-medium">{requirement.status}</dd>
        </div>
      </dl>

      <section className="mt-5">
        <h2 className="text-sm font-semibold tracking-tight">Specification</h2>
        <ul className="mt-2 space-y-1">
          {requirement.attributes.map((attribute) => (
            <li key={attribute.key} className="text-[12px]">
              <span className="font-medium">{attribute.label}</span>{" "}
              <span className="text-muted-foreground">{attribute.comparator.replace(/_/g, " ")}</span>{" "}
              {attribute.expected.type === "number"
                ? `${attribute.expected.value}${attribute.expected.unit === undefined ? "" : ` ${attribute.expected.unit}`}`
                : attribute.expected.type === "range"
                  ? `${attribute.expected.min}–${attribute.expected.max}${attribute.expected.unit === undefined ? "" : ` ${attribute.expected.unit}`}`
                  : attribute.expected.type === "list"
                    ? attribute.expected.values.join(", ")
                    : attribute.expected.type === "text"
                      ? attribute.expected.value
                      : attribute.expected.value
                        ? "yes"
                        : "no"}
              {attribute.severity === "advisory" && (
                <span className="ml-1 text-[11px] text-muted-foreground">(advisory)</span>
              )}
            </li>
          ))}
        </ul>
      </section>

      {done !== null && (
        <p className="mt-4 rounded border border-emerald-500/40 bg-emerald-500/5 p-3 text-[13px]">{done}</p>
      )}
      {error !== null && (
        <p className="mt-4 rounded border border-red-500/40 bg-red-500/5 p-3 text-[13px]">{error}</p>
      )}

      <section className="mt-6">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-sm font-semibold tracking-tight">
            Who could supply it
            {requirement.incapableCount > 0 && (
              <span className="ml-2 text-[11px] font-normal text-muted-foreground">
                {requirement.incapableCount} other supplier(s) assessed and genuinely unable
              </span>
            )}
          </h2>
          {maySource && (
            <form method="post" action="/api/requirements/action">
              <input type="hidden" name="action" value="source" />
              <input type="hidden" name="requirementId" value={requirement.id} />
              <button type="submit" className="rounded border px-3 py-1.5 text-[12px] hover:bg-muted">
                {requirement.options.length === 0 ? "Find suppliers" : "Re-assess"}
              </button>
            </form>
          )}
        </div>

        {requirement.options.length === 0 ? (
          <p className="mt-3 rounded border border-dashed p-6 text-center text-[13px] text-muted-foreground">
            {requirement.status === "open"
              ? maySource
                ? "Not assessed yet. Find suppliers to see who could make this."
                : "Not assessed yet. A profile with sourcing rights can run the assessment."
              : "Assessed, and nobody in the register can supply it — including with a change. Widen the supplier base."}
          </p>
        ) : (
          <div className="mt-3 space-y-3">
            {requirement.options.map((option) => (
              <Option
                key={option.matchId}
                option={option}
                requirementId={requirement.id}
                mayDecide={mayDecide}
              />
            ))}
          </div>
        )}
      </section>

      <footer className="mt-6 border-t pt-3 text-[11px] text-muted-foreground">
        Nothing here is sent. An approved intimation is queued for a sender that does not exist yet. Where a
        counterparty is linked to a screened contractor the database refuses approval without a current clear
        result; a supplier with no such link is not screened at all, so approving one is your judgement alone.
        {session.ok && " The order of suppliers shown to your profile is recorded."}
      </footer>
    </div>
  );
}
