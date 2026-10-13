import { Badge } from "@/components/ui/badge";
import type { HedgeResponse } from "@/lib/routing/client";

const money = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
});

function Metric({
  label,
  value,
  hint,
  tone = "default",
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: "default" | "warn" | "good";
}) {
  const colour =
    tone === "warn"
      ? "text-amber-700 dark:text-amber-400"
      : tone === "good"
        ? "text-emerald-600 dark:text-emerald-400"
        : "text-foreground";
  return (
    <div className="border-b border-border/60 px-3 py-2.5 last:border-0">
      <p className="text-[10px] uppercase tracking-wider text-muted-foreground">{label}</p>
      <p className={`mt-0.5 text-sm font-semibold tabular-nums ${colour}`}>{value}</p>
      {hint && <p className="mt-0.5 text-[10px] leading-relaxed text-muted-foreground">{hint}</p>}
    </div>
  );
}

/**
 * Shown in place of the locked-margin figures when a knock-out barrier is hedging the route.
 * A margin table would imply a floor that the barrier can remove, so the panel swaps to the tail
 * numbers instead of presenting a number that is not actually locked.
 */
function BarrierAlert({ hedge }: { hedge: HedgeResponse }) {
  const gap =
    hedge.hedged_risk && hedge.unhedged_risk
      ? hedge.hedged_risk.expected_shortfall - hedge.hedged_risk.value_at_risk
      : 0;
  return (
    <div className="border-b border-amber-500/40 bg-amber-500/5 px-3 py-2.5">
      <div className="flex items-center gap-1.5">
        <span aria-hidden>⚠</span>
        <p className="text-[11px] font-semibold uppercase tracking-wider text-amber-800 dark:text-amber-300">
          Barrier active — margin not locked
        </p>
      </div>
      <p className="mt-1 text-[10px] leading-relaxed text-amber-800 dark:text-amber-300">
        A knock-out is hedging this route. Above the barrier the option is extinguished and the
        exposure reopens, so there is no bounded worst case and no locked margin to report.
      </p>
      {gap > 0 && (
        <p className="mt-1.5 text-[10px] tabular-nums text-amber-800 dark:text-amber-300">
          Tail beyond VaR: <span className="font-semibold">{money.format(gap)}</span> of expected loss
          sits past the 99% threshold.
        </p>
      )}
    </div>
  );
}

export function RiskPanel({ hedge, error }: { hedge: HedgeResponse | null; error?: string }) {
  const capped = hedge?.protection_is_capped ?? true;

  return (
    <section aria-labelledby="risk-heading" className="flex min-h-0 flex-col">
      <div className="flex items-baseline justify-between border-b border-border/60 px-3 py-2">
        <h2 id="risk-heading" className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          Risk &amp; Hedging
        </h2>
        {hedge?.hedged_risk && (
          <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
            {(hedge.hedged_risk.confidence * 100).toFixed(0)}% · {hedge.hedged_risk.horizon_days}d
          </Badge>
        )}
      </div>

      <div className="flex-1 lg:min-h-0 lg:overflow-y-auto">
        {error ? (
          <p className="px-3 py-6 text-xs text-muted-foreground">Risk unavailable — {error}</p>
        ) : !hedge ? (
          <p className="px-3 py-6 text-xs text-muted-foreground">
            No hedging programme configured for this corridor.
          </p>
        ) : (
          <>
            {!capped && <BarrierAlert hedge={hedge} />}

            {hedge.parametric_risk && (
              <Metric
                label="Parametric VaR (delta-normal)"
                value={money.format(hedge.parametric_risk.value_at_risk)}
                hint="Symmetric normal approximation. Understates a cost exposure's upside tail."
              />
            )}
            {hedge.unhedged_risk && (
              <Metric
                label="Monte Carlo VaR — unhedged"
                value={money.format(hedge.unhedged_risk.value_at_risk)}
                hint={`Lognormal, full revaluation over ${hedge.unhedged_risk.simulations?.toLocaleString("en-US")} scenarios.`}
              />
            )}
            {hedge.hedged_risk && (
              <Metric
                label="Monte Carlo VaR — hedged"
                value={money.format(hedge.hedged_risk.value_at_risk)}
                tone="good"
                hint={
                  hedge.unhedged_risk
                    ? `${(
                        (1 - hedge.hedged_risk.value_at_risk / hedge.unhedged_risk.value_at_risk) * 100
                      ).toFixed(0)}% reduction against the unhedged book.`
                    : undefined
                }
              />
            )}
            {hedge.hedged_risk && (
              <Metric
                label="Expected shortfall (ES)"
                value={money.format(hedge.hedged_risk.expected_shortfall)}
                tone={capped ? "default" : "warn"}
                hint={
                  capped
                    ? "Mean loss beyond the VaR threshold. It equals the hedged VaR here because the cap makes every tail scenario lose the same amount — not a duplicated figure."
                    : "Mean loss beyond the VaR threshold — the number that moves when a barrier fails."
                }
              />
            )}

            {capped ? (
              <>
                <Metric
                  label="Net landed cost"
                  value={money.format(hedge.net_landed_cost)}
                  hint={`Physical ${money.format(hedge.physical_landed_cost)} + premium ${money.format(hedge.fx_premium)}.`}
                />
                {hedge.worst_case_landed_cost !== null && (
                  <Metric label="Worst case (capped)" value={money.format(hedge.worst_case_landed_cost)} />
                )}
                {hedge.locked_margin_pct !== null && (
                  <Metric
                    label="Locked net margin"
                    value={`${hedge.locked_margin_pct.toFixed(2)}%`}
                    tone="good"
                    hint={
                      hedge.unhedged_margin_pct !== null
                        ? `Unhedged ${hedge.unhedged_margin_pct.toFixed(2)}%; the gap is the cost of certainty.`
                        : undefined
                    }
                  />
                )}
              </>
            ) : (
              <Metric
                label="Worst case"
                value="Unbounded"
                tone="warn"
                hint="Knock-out barrier: protection can be extinguished before expiry."
              />
            )}

            {hedge.commodity_hedge && (
              <Metric
                label={`${hedge.commodity_hedge.symbol} futures`}
                value={`${hedge.commodity_hedge.contracts} contracts`}
                hint={`Ratio ${hedge.commodity_hedge.hedge_ratio.toFixed(2)} · removes ${(hedge.commodity_hedge.variance_reduction * 100).toFixed(0)}% of variance · ${hedge.commodity_hedge.residual_quantity.toFixed(1)} units unhedged.`}
              />
            )}

            {hedge.warnings.length > 0 && (
              <ul className="space-y-1.5 px-3 py-2.5">
                {hedge.warnings.map((warning) => (
                  <li key={warning} className="text-[10px] leading-relaxed text-muted-foreground">
                    · {warning}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </section>
  );
}
