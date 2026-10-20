/**
 * Renders one readout. Presentational only — which facts exist, and how serious each is, was
 * decided in `lib/operations/readout.ts` so the three modes cannot disagree.
 *
 * No client JavaScript: the mode switch is three links, so the view is server-rendered, shareable
 * as a URL and works before hydration.
 */
import Link from "next/link";
import type { Readout, ReadoutItem, ReadoutMode, Severity } from "@/lib/operations/readout";

const MODE_LABEL: Record<ReadoutMode, { name: string; hint: string }> = {
  plain: { name: "Plain", hint: "No jargon" },
  business: { name: "Business", hint: "Finance and industry terms" },
  technical: { name: "Technical", hint: "Everything, with commands" },
};

const SEVERITY_STYLE: Record<Severity, { dot: string; label: string; ring: string }> = {
  blocked: { dot: "bg-red-500", label: "Blocked", ring: "border-red-500/40" },
  attention: { dot: "bg-amber-500", label: "Needs attention", ring: "border-amber-500/40" },
  ok: { dot: "bg-emerald-500", label: "OK", ring: "border-border" },
};

function ItemCard({ item, mode }: { item: ReadoutItem; mode: ReadoutMode }) {
  const style = SEVERITY_STYLE[item.severity];
  return (
    <article className={`rounded-lg border ${style.ring} bg-card p-4`}>
      <div className="flex items-start gap-2">
        <span className={`mt-1.5 size-2 shrink-0 rounded-full ${style.dot}`} aria-hidden />
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold tracking-tight">{item.title}</h3>
          <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">{item.detail}</p>

          {item.action !== null && (
            <p className="mt-2 text-[13px] font-medium">
              <span className="text-muted-foreground">Next step: </span>
              {item.action}
            </p>
          )}

          {mode === "technical" && item.command !== undefined && (
            <pre className="mt-2 overflow-x-auto rounded border bg-muted/50 p-2 font-mono text-[11px]">
              {item.command}
            </pre>
          )}

          {item.facts.length > 0 && (
            <dl className="mt-3 flex flex-wrap gap-x-5 gap-y-1">
              {item.facts.map((fact) => (
                <div key={fact.label} className="flex items-baseline gap-1.5">
                  <dt className="text-[11px] text-muted-foreground">{fact.label}</dt>
                  <dd className={`text-[11px] font-medium ${mode === "technical" ? "font-mono" : ""}`}>
                    {fact.value}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </div>
        <span className="shrink-0 rounded-full border px-2 py-0.5 text-[10px] text-muted-foreground">
          {style.label}
        </span>
      </div>
    </article>
  );
}

/**
 * The accountable controls. Shown only in the technical view, only to a signed-in operator, and
 * only as plain form posts — the session cookie is sameSite strict, which is what stops another
 * site submitting these on an operator's behalf.
 */
function Controls({ operator, permissions }: { operator: string; permissions: Permissions }) {
  const nothingPermitted =
    !permissions.runScreening && !permissions.clearReview && !permissions.approveCalibration;

  return (
    <section className="mt-5 rounded-lg border border-dashed p-4">
      <h2 className="text-sm font-semibold tracking-tight">Controls</h2>
      <p className="mt-1 text-[12px] text-muted-foreground">
        Signed in as <span className="font-medium">{operator}</span> ({permissions.role.replace(/_/g, " ")}).
        Every action below is recorded against that name, and the database refuses it without one.
      </p>

      {nothingPermitted && (
        <p className="mt-3 text-[12px]">
          This profile can read everything here and change none of it. That is what a viewer is for.
        </p>
      )}

      {permissions.runScreening && (
      <form method="post" action="/api/operations/action" className="mt-3 flex flex-wrap items-end gap-2">
        <input type="hidden" name="action" value="screen-stale" />
        <button type="submit" className="rounded border px-3 py-1.5 text-[12px] hover:bg-muted">
          Screen everyone the gate would refuse
        </button>
      </form>
      )}

      {permissions.approveCalibration && (
      <form method="post" action="/api/operations/action" className="mt-3 flex flex-wrap items-end gap-2">
        <input type="hidden" name="action" value="approve-calibration" />
        <label className="text-[11px] text-muted-foreground">
          Calibration id
          <input
            name="calibrationId"
            required
            placeholder="uuid"
            className="ml-2 w-72 rounded border bg-background px-2 py-1 font-mono text-[11px]"
          />
        </label>
        <label className="text-[11px] text-muted-foreground">
          Note
          <input name="note" className="ml-2 w-56 rounded border bg-background px-2 py-1 text-[11px]" />
        </label>
        <button type="submit" className="rounded border px-3 py-1.5 text-[12px] hover:bg-muted">
          Approve calibration
        </button>
      </form>
      )}

      {permissions.clearReview && (
      <form method="post" action="/api/operations/action" className="mt-3 flex flex-wrap items-end gap-2">
        <input type="hidden" name="action" value="clear-review" />
        <label className="text-[11px] text-muted-foreground">
          Contractor id
          <input
            name="contractorId"
            required
            placeholder="uuid"
            className="ml-2 w-72 rounded border bg-background px-2 py-1 font-mono text-[11px]"
          />
        </label>
        <label className="text-[11px] text-muted-foreground">
          Reason (required)
          <input name="note" required className="ml-2 w-56 rounded border bg-background px-2 py-1 text-[11px]" />
        </label>
        <button type="submit" className="rounded border px-3 py-1.5 text-[12px] hover:bg-muted">
          Clear screening review
        </button>
      </form>
      )}

      <form method="post" action="/api/auth" className="mt-4">
        <input type="hidden" name="intent" value="signout" />
        <button type="submit" className="text-[11px] text-muted-foreground underline">
          Sign out
        </button>
      </form>
    </section>
  );
}

export interface Permissions {
  role: string;
  runScreening: boolean;
  clearReview: boolean;
  approveCalibration: boolean;
}

export function ReadoutView({
  readout,
  takenAt,
  operator = null,
  permissions = null,
  signInAvailable = false,
  flash,
}: {
  readout: Readout;
  takenAt: Date;
  operator?: string | null;
  permissions?: Permissions | null;
  signInAvailable?: boolean;
  flash?: { done: string | null; error: string | null };
}) {
  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-6">
      <header>
        <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Operations</p>
        <h1 className="mt-1 text-xl font-semibold tracking-tight">{readout.headline}</h1>
        <p className={`mt-2 text-[13px] text-muted-foreground ${readout.mode === "technical" ? "font-mono" : ""}`}>
          {readout.summary}
        </p>
      </header>

      <nav aria-label="Detail level" className="mt-4 flex flex-wrap gap-2">
        {(Object.keys(MODE_LABEL) as ReadoutMode[]).map((mode) => {
          const active = mode === readout.mode;
          return (
            <Link
              key={mode}
              href={`/operations?view=${mode}`}
              aria-current={active ? "page" : undefined}
              className={`rounded-full border px-3 py-1 text-[12px] transition-colors ${
                active ? "border-foreground bg-foreground text-background" : "hover:bg-muted"
              }`}
            >
              {MODE_LABEL[mode].name}
              <span className={`ml-1.5 text-[10px] ${active ? "opacity-70" : "text-muted-foreground"}`}>
                {MODE_LABEL[mode].hint}
              </span>
            </Link>
          );
        })}
      </nav>

      {flash?.done !== undefined && flash.done !== null && (
        <p className="mt-4 rounded border border-emerald-500/40 bg-emerald-500/5 p-3 text-[13px]">{flash.done}</p>
      )}
      {flash?.error !== undefined && flash.error !== null && (
        <p className="mt-4 rounded border border-red-500/40 bg-red-500/5 p-3 text-[13px]">{flash.error}</p>
      )}

      <section className="mt-5 space-y-3">
        {readout.items.map((item) => (
          <ItemCard key={item.id} item={item} mode={readout.mode} />
        ))}
      </section>

      {readout.mode === "technical" && operator !== null && permissions !== null && (
        <Controls operator={operator} permissions={permissions} />
      )}

      <footer className="mt-6 border-t pt-3 text-[11px] text-muted-foreground">
        <p>
          Read at {takenAt.toISOString().replace("T", " ").slice(0, 19)} UTC.{" "}
          {operator !== null
            ? "Actions are recorded against the signed-in operator."
            : readout.mode === "technical" && signInAvailable
              ? "Read-only. Actions that change who gets contacted need a named operator."
              : "Read-only. Actions that change who gets contacted run from the command line, where they record who made them."}
          {operator === null && signInAvailable && (
            <>
              {" "}
              <a className="underline" href="/login">
                Sign in
              </a>
              .
            </>
          )}
        </p>
      </footer>
    </div>
  );
}
