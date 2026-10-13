/**
 * Persona 4 command dashboard — Industrial Procurement & Logistics Manager.
 *
 * Three lanes, matching the agreed layout: policies and signals on the left, multimodal route
 * arbitrage in the centre, risk and hedging on the right.
 *
 * A server component by design. The database read and the routing-service calls happen here, and
 * confidential signals are redacted inside `lib/dashboard/queries` before anything is serialised
 * to the browser. Each data source degrades independently: a routing-service outage leaves the
 * policy rail intact rather than blanking the page.
 */
import { LaneComparison } from "@/components/command/lane-comparison";
import { PolicyRail } from "@/components/command/policy-rail";
import { RiskPanel } from "@/components/command/risk-panel";
import { defaultCorridor, listPolicies, listSignals, listTradeNodes } from "@/lib/dashboard/queries";
import { RoutingClient, type ArbitrageResponse, type HedgeResponse } from "@/lib/routing/client";

export const dynamic = "force-dynamic";
export const metadata = { title: "Command · SupplyChainPulse" };

/** Illustrative hedging programme. Replace with the operator's real book once positions are modelled. */
const DEMO_HEDGE = {
  units: 10_000,
  declaredValueOrigin: 100,
  fx: {
    pair: "INR/USD",
    notional_foreign: 95_833_333,
    spot: 0.012,
    strike: 0.0125,
    volatility: 0.09,
    domestic_rate: 0.045,
    foreign_rate: 0.065,
  },
  revenue_total: 2_000_000,
} as const;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default async function CommandPage({
  searchParams,
}: {
  searchParams: Promise<{ origin?: string; destination?: string; barrier?: string }>;
}) {
  const params = await searchParams;

  const [policies, signals, nodes] = await Promise.all([
    listPolicies().catch(() => []),
    listSignals().catch(() => []),
    listTradeNodes().catch(() => []),
  ]);

  const fallback = defaultCorridor(nodes);
  const origin = params.origin ?? fallback?.origin;
  const destination = params.destination ?? fallback?.destination;
  // Toggle to demonstrate the barrier alert replacing the locked-margin figures.
  const useBarrier = params.barrier === "knockout";

  let arbitrage: ArbitrageResponse | null = null;
  let hedge: HedgeResponse | null = null;
  let routingError: string | undefined;

  if (origin && destination && origin !== destination) {
    const client = new RoutingClient();
    const basis = { declared_value_origin: DEMO_HEDGE.declaredValueOrigin };
    const [arbitrageResult, hedgeResult] = await Promise.allSettled([
      client.arbitrage({
        origin_node_id: origin,
        destination_node_id: destination,
        basis,
        units: DEMO_HEDGE.units,
        k: 4,
      }),
      client.hedge({
        origin_node_id: origin,
        destination_node_id: destination,
        basis,
        units: DEMO_HEDGE.units,
        horizon_days: 60,
        simulations: 20_000,
        revenue_total: DEMO_HEDGE.revenue_total,
        fx: useBarrier
          ? { ...DEMO_HEDGE.fx, barrier_type: "up_and_out" as const, barrier: 0.0135 }
          : DEMO_HEDGE.fx,
      }),
    ]);

    if (arbitrageResult.status === "fulfilled") arbitrage = arbitrageResult.value;
    else routingError = describe(arbitrageResult.reason);
    if (hedgeResult.status === "fulfilled") hedge = hedgeResult.value;
    else routingError ??= describe(hedgeResult.reason);
  } else if (nodes.length === 0) {
    routingError = "no trade nodes are loaded";
  }

  return (
    <div className="flex min-h-dvh flex-col lg:h-dvh">
      <header className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-border/60 px-4 py-2.5">
        <div>
          <h1 className="text-sm font-semibold tracking-tight">SupplyChainPulse · Command</h1>
          <p className="text-[11px] text-muted-foreground">
            Procurement &amp; logistics execution — policies, multimodal arbitrage, hedged risk
          </p>
        </div>
        <p className="font-mono text-[10px] text-muted-foreground">
          {policies.length} policies · {signals.length} signals · {nodes.length} trade nodes
        </p>
      </header>

      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(260px,1fr)_minmax(0,2fr)_minmax(260px,1fr)]">
        <PolicyRail policies={policies} signals={signals} />
        <LaneComparison arbitrage={arbitrage} error={routingError} />
        <RiskPanel hedge={hedge} error={routingError} />
      </div>
    </div>
  );
}
