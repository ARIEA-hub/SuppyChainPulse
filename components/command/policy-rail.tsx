import { Badge } from "@/components/ui/badge";
import type { PolicyView, SignalView } from "@/lib/dashboard/queries";

function StatusDot({ tone }: { tone: "active" | "pending" | "confidential" }) {
  const colour =
    tone === "active" ? "bg-emerald-500" : tone === "pending" ? "bg-amber-500" : "bg-violet-500";
  return <span aria-hidden className={`mt-1.5 size-1.5 shrink-0 rounded-full ${colour}`} />;
}

function PolicyRow({ policy }: { policy: PolicyView }) {
  return (
    <li className="flex gap-2 border-b border-border/60 px-3 py-2.5 last:border-0">
      <StatusDot tone={policy.status} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-medium text-foreground">{policy.title}</p>
        <p className="mt-0.5 font-mono text-[10px] text-muted-foreground">
          {policy.policyCode} · {policy.jurisdiction}
        </p>
        <div className="mt-1.5 flex items-center gap-1.5">
          <Badge variant={policy.status === "active" ? "default" : "outline"} className="h-4 px-1.5 text-[10px]">
            {policy.status === "active" ? "Active" : `Effective ${policy.enforcementDate}`}
          </Badge>
          {policy.noticesSent > 0 && (
            <span className="text-[10px] text-muted-foreground">{policy.noticesSent} notified</span>
          )}
        </div>
      </div>
    </li>
  );
}

function SignalRow({ signal }: { signal: SignalView }) {
  const confidential = signal.visibility === "confidential";
  return (
    <li className="flex gap-2 border-b border-border/60 px-3 py-2.5 last:border-0">
      <StatusDot tone={confidential ? "confidential" : "active"} />
      <div className="min-w-0 flex-1">
        <p
          className={`truncate text-xs font-medium ${confidential ? "font-mono text-violet-600 dark:text-violet-400" : "text-foreground"}`}
        >
          {signal.displayName}
        </p>
        <p className="mt-0.5 text-[10px] text-muted-foreground">
          {signal.pillar.replace(/_/g, " ")} · {signal.budgetLabel}
          {confidential && (
            /* The operator sees a buffer, never a point: the true location is not in this payload. */
            <>
              {" · "}
              <span title="Location is grid-snapped before leaving the server">
                within ~{signal.location.bufferMiles} mi of {signal.location.latitude.toFixed(1)},{" "}
                {signal.location.longitude.toFixed(1)}
              </span>
            </>
          )}
        </p>
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {confidential ? (
            <Badge variant="outline" className="h-4 border-violet-500/40 px-1.5 text-[10px] text-violet-600 dark:text-violet-400">
              Name masked
            </Badge>
          ) : (
            <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
              Public
            </Badge>
          )}
          {signal.maskedMatchCount > 0 && (
            <span className="text-[10px] text-muted-foreground">{signal.maskedMatchCount} masked</span>
          )}
          {signal.policyNoticeCount > 0 && (
            <span className="text-[10px] text-muted-foreground">{signal.policyNoticeCount} policy</span>
          )}
        </div>
      </div>
    </li>
  );
}

export function PolicyRail({ policies, signals }: { policies: PolicyView[]; signals: SignalView[] }) {
  return (
    <section aria-labelledby="rail-heading" className="flex min-h-0 flex-col border-border/60 lg:border-r">
      <h2
        id="rail-heading"
        className="border-b border-border/60 px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground"
      >
        Policies &amp; Signals
      </h2>
      <div className="flex-1 lg:min-h-0 lg:overflow-y-auto">
        {policies.length === 0 && signals.length === 0 ? (
          <p className="px-3 py-6 text-xs text-muted-foreground">
            No policies or signals ingested yet.
          </p>
        ) : (
          <>
            {policies.length > 0 && (
              <ul>
                {policies.map((policy) => (
                  <PolicyRow key={policy.id} policy={policy} />
                ))}
              </ul>
            )}
            {signals.length > 0 && (
              <>
                <p className="bg-muted/40 px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Signals
                </p>
                <ul>
                  {signals.map((signal) => (
                    <SignalRow key={signal.id} signal={signal} />
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </div>
    </section>
  );
}
