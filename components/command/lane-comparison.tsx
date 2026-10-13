import { Badge } from "@/components/ui/badge";
import type { ArbitrageResponse } from "@/lib/routing/client";

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2 });
const compact = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  notation: "compact",
  maximumFractionDigits: 1,
});

type Option = ArbitrageResponse["options"][number];

function LaneCard({ option, index, isBest }: { option: Option; index: number; isBest: boolean }) {
  const { route } = option;
  const flagged = route.requires_review;
  const modes = [...new Set(route.legs.map((leg) => leg.mode).filter(Boolean))].join(" + ");
  const label = route.is_direct ? `Direct${modes ? ` ${modes}` : ""}` : `Arbitrage via ${route.node_names.slice(1, -1).join(" → ")}`;

  return (
    <li
      className={`rounded-md border px-3 py-2.5 ${
        flagged
          ? "border-amber-500/40 bg-amber-500/5"
          : isBest
            ? "border-emerald-500/50 bg-emerald-500/5"
            : "border-border/60"
      }`}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <div className="min-w-0">
          <p className="text-xs font-medium text-foreground">
            <span className="text-muted-foreground">Lane {index + 1}:</span> {label}
          </p>
          <p className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground">
            {route.node_names.join(" → ")}
          </p>
        </div>
        <div className="flex items-baseline gap-3 tabular-nums">
          <span className="text-sm font-semibold text-foreground">{money.format(route.landed_cost_per_unit)}</span>
          <span className="text-xs text-muted-foreground">{route.total_transit_days} days</span>
        </div>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {isBest && !flagged && (
          <Badge className="h-4 bg-emerald-600 px-1.5 text-[10px] hover:bg-emerald-600">Selected</Badge>
        )}
        {flagged && (
          <Badge variant="outline" className="h-4 border-amber-500/50 px-1.5 text-[10px] text-amber-700 dark:text-amber-400">
            ⚠ Origin flagged — skipped
          </Badge>
        )}
        {route.legs.some((leg) => leg.hs_code_transformation) && (
          <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
            HS shift validated
          </Badge>
        )}
        {route.legs.some((leg) => leg.duty_deferred) && (
          <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
            FTZ duty deferred
          </Badge>
        )}
        <span className="text-[10px] text-muted-foreground">
          duty {money.format(route.total_duty)} ({(route.effective_tariff_rate * 100).toFixed(2)}%)
        </span>
        {option.savings_per_unit !== 0 && (
          <span
            className={`text-[10px] tabular-nums ${option.savings_per_unit > 0 ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground"}`}
          >
            {option.savings_per_unit > 0 ? "saves " : "costs "}
            {money.format(Math.abs(option.savings_per_unit))}/unit
          </span>
        )}
      </div>

      {flagged && route.compliance_notes.length > 0 && (
        <p className="mt-2 border-l-2 border-amber-500/50 pl-2 text-[10px] leading-relaxed text-amber-800 dark:text-amber-300">
          {route.compliance_notes[0]}
        </p>
      )}
    </li>
  );
}

export function LaneComparison({
  arbitrage,
  error,
}: {
  arbitrage: ArbitrageResponse | null;
  error?: string;
}) {
  return (
    <section aria-labelledby="lanes-heading" className="flex min-h-0 flex-col border-border/60 lg:border-r">
      <div className="flex items-baseline justify-between border-b border-border/60 px-3 py-2">
        <h2 id="lanes-heading" className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          Route Topology / Multimodal Arbitrage
        </h2>
        {arbitrage?.search && (
          <span
            className={`font-mono text-[10px] ${arbitrage.search.optimality === "proven" ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400"}`}
            title={
              arbitrage.search.optimality === "proven"
                ? "Every unexplored route was bounded out: this is the true top-K."
                : "Enumeration hit its budget: best-effort, not a proof."
            }
          >
            {arbitrage.search.optimality}
          </span>
        )}
      </div>

      <div className="flex-1 space-y-2 p-3 lg:min-h-0 lg:overflow-y-auto">
        {error ? (
          <p className="rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
            Routing service unavailable — {error}
          </p>
        ) : !arbitrage || arbitrage.options.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No routes found. Seed `trade_nodes` and `trade_lanes` to populate this view.
          </p>
        ) : (
          <>
            {arbitrage.baseline && (
              <p className="text-[10px] text-muted-foreground">
                Baseline {arbitrage.baseline_is_direct ? "(direct lane)" : "(cheapest available)"}:{" "}
                <span className="tabular-nums">{money.format(arbitrage.baseline.landed_cost_per_unit)}</span>/unit ·
                best saving{" "}
                <span className="tabular-nums text-emerald-600 dark:text-emerald-400">
                  {compact.format(arbitrage.max_savings_total)}
                </span>{" "}
                over {arbitrage.units.toLocaleString("en-US")} units
              </p>
            )}
            <ul className="space-y-2">
              {arbitrage.options.map((option, index) => (
                <LaneCard
                  key={option.route.lane_ids.join("-")}
                  option={option}
                  index={index}
                  isBest={index === arbitrage.best_option_index}
                />
              ))}
            </ul>
            {arbitrage.bottleneck_node_names.length > 0 && (
              <p className="rounded-md border border-border/60 px-3 py-2 text-[10px] text-muted-foreground">
                <span className="font-medium text-foreground">Corridor chokepoint:</span> every route depends on{" "}
                {arbitrage.bottleneck_node_names.join(", ")}.
              </p>
            )}
          </>
        )}
      </div>
    </section>
  );
}
