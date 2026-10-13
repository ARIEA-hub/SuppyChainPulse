/**
 * Typed client for the Python routing microservice (services/routing).
 *
 * The Next.js app and the BullMQ workers call the service over HTTP rather than reimplementing
 * the route maths; the service owns the algorithms, this module owns the wire contract.
 * Response shapes mirror `services/routing/app/schemas.py` — update both together.
 */
import { z } from "zod";

const DEFAULT_TIMEOUT_MS = 30_000;

export class RoutingServiceError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "RoutingServiceError";
  }
}

// --- wire types -------------------------------------------------------------------------------

export interface TradeNodePayload {
  id: string;
  node_name: string;
  country_code: string;
  facility_type?: "origin_supplier" | "ftz_hub" | "processing_plant" | "destination" | null;
  compliance_attributes?: string[];
}

export interface TradeLanePayload {
  id: string;
  origin_node_id: string;
  destination_node_id: string;
  freight_cost_per_unit: number;
  transit_days: number;
  /** Decimal fraction: 0.25 is 25%. */
  tariff_rate: number;
  processing_cost_per_unit?: number;
  /** True when processing at the destination causes an HS-code shift (substantial transformation). */
  hs_code_transformation?: boolean;
  mode?: string | null;
}

export interface CostBasisPayload {
  declared_value_origin: number;
  units?: number;
  valuation_basis?: "fob" | "cif";
  insurance_per_unit?: number;
  preferential_tariff_ceiling?: number;
}

export interface RouteConstraintsPayload {
  max_transit_days?: number | null;
  max_hops?: number | null;
  excluded_node_ids?: string[];
  required_node_attributes?: string[];
  reject_unsubstantiated_origin?: boolean;
}

export interface ArbitrageRequest {
  origin_node_id: string;
  destination_node_id: string;
  basis: CostBasisPayload;
  units?: number;
  k?: number;
  constraints?: RouteConstraintsPayload;
  include_bottlenecks?: boolean;
  /** Supply the network inline; omit to have the service read it from Postgres. */
  graph?: { nodes: TradeNodePayload[]; lanes: TradeLanePayload[] };
  country_codes?: string[] | null;
}

const legSchema = z.object({
  lane_id: z.string(),
  from_node_name: z.string(),
  to_node_name: z.string(),
  mode: z.string().nullable(),
  freight: z.number(),
  processing: z.number(),
  duty: z.number(),
  duty_base: z.number(),
  tariff_rate: z.number(),
  transit_days: z.number().int(),
  duty_deferred: z.boolean(),
  hs_code_transformation: z.boolean(),
});

const routeSchema = z.object({
  node_ids: z.array(z.string()),
  node_names: z.array(z.string()),
  lane_ids: z.array(z.string()),
  legs: z.array(legSchema),
  landed_cost_per_unit: z.number(),
  total_landed_cost: z.number(),
  total_transit_days: z.number().int(),
  total_freight: z.number(),
  total_processing: z.number(),
  total_duty: z.number(),
  effective_tariff_rate: z.number(),
  hop_count: z.number().int(),
  is_direct: z.boolean(),
  requires_review: z.boolean(),
  compliance_flags: z.array(z.string()),
  compliance_notes: z.array(z.string()),
});

const arbitrageResponseSchema = z.object({
  origin_node_id: z.string(),
  destination_node_id: z.string(),
  units: z.number(),
  baseline: routeSchema.nullable(),
  baseline_is_direct: z.boolean(),
  options: z.array(
    z.object({
      route: routeSchema,
      savings_per_unit: z.number(),
      savings_total: z.number(),
      savings_pct: z.number(),
      additional_transit_days: z.number().int(),
      duty_saved_per_unit: z.number(),
    }),
  ),
  best_option_index: z.number().int().nullable(),
  max_savings_total: z.number(),
  bottleneck_node_ids: z.array(z.string()),
  bottleneck_node_names: z.array(z.string()),
  search: z
    .object({
      optimality: z.enum(["proven", "budget_exhausted"]),
      node_sequences_examined: z.number().int(),
      lane_combinations_scored: z.number().int(),
      rejected: z.record(z.string(), z.number()),
    })
    .nullable(),
  warnings: z.array(z.string()),
});

const varSchema = z.object({
  confidence: z.number(),
  horizon_days: z.number().int(),
  value_at_risk: z.number(),
  expected_shortfall: z.number(),
  mean_pnl: z.number(),
  method: z.string(),
  simulations: z.number().int().nullable(),
  expected_shortfall_stderr: z.number().nullable(),
  percentiles: z.record(z.string(), z.number()),
});

const hedgeResponseSchema = z.object({
  route: routeSchema,
  units: z.number(),
  physical_landed_cost: z.number(),
  fx_premium: z.number(),
  fx_option_value: z.number(),
  fx_delta: z.number(),
  net_landed_cost: z.number(),
  /** Null when a knock-out barrier leaves the tail open — the loss is then unbounded. */
  worst_case_landed_cost: z.number().nullable(),
  protection_is_capped: z.boolean(),
  commodity_hedge: z
    .object({
      symbol: z.string(),
      hedge_ratio: z.number(),
      contracts: z.number().int(),
      hedged_quantity: z.number(),
      residual_quantity: z.number(),
      variance_reduction: z.number(),
      notional: z.number(),
    })
    .nullable(),
  unhedged_risk: varSchema.nullable(),
  hedged_risk: varSchema.nullable(),
  /** Delta-normal VaR on the same exposure. Differs from `unhedged_risk` by convention. */
  parametric_risk: varSchema.nullable().optional(),
  locked_margin_pct: z.number().nullable(),
  unhedged_margin_pct: z.number().nullable(),
  warnings: z.array(z.string()),
});

const healthSchema = z.object({
  status: z.enum(["ok", "degraded"]),
  database: z.enum(["connected", "not_configured", "unavailable"]),
});

export type ArbitrageResponse = z.infer<typeof arbitrageResponseSchema>;
export type HedgeResponse = z.infer<typeof hedgeResponseSchema>;
export type RoutingHealth = z.infer<typeof healthSchema>;
export type PricedRoute = z.infer<typeof routeSchema>;

export interface HedgeRequest extends ArbitrageRequest {
  route_index?: number;
  horizon_days?: number | null;
  fx?: {
    pair: string;
    notional_foreign: number;
    spot: number;
    strike: number;
    volatility: number;
    domestic_rate: number;
    foreign_rate: number;
    option_type?: "call" | "put";
    barrier_type?: "down_and_in" | "down_and_out" | "up_and_in" | "up_and_out" | null;
    barrier?: number | null;
    rebate?: number;
  };
  commodity?: {
    commodity: string;
    quantity: number;
    spot_price: number;
    volatility: number;
    futures_symbol: string;
    futures_price: number;
    contract_size: number;
    futures_volatility: number;
    correlation?: number;
    hedge_ratio?: number | null;
  };
  revenue_total?: number | null;
  confidence?: number;
  simulations?: number;
  factor_correlation?: number;
}

// --- client -----------------------------------------------------------------------------------

export interface RoutingClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class RoutingClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: RoutingClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? process.env.ROUTING_SERVICE_URL ?? "http://localhost:8000").replace(
      /\/+$/,
      "",
    );
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async request<T>(path: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      const aborted = error instanceof Error && error.name === "AbortError";
      throw new RoutingServiceError(
        aborted ? `Routing service timed out after ${this.timeoutMs}ms` : `Routing service unreachable`,
        undefined,
        { cause: error },
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      // FastAPI puts the reason in `detail`; fall back to the raw body when it is not JSON.
      const text = await response.text().catch(() => "");
      let detail = text;
      try {
        detail = JSON.stringify(JSON.parse(text).detail ?? text);
      } catch {
        /* keep the raw text */
      }
      throw new RoutingServiceError(`Routing service returned ${response.status}: ${detail}`, response.status);
    }

    const parsed = schema.safeParse(await response.json());
    if (!parsed.success) {
      throw new RoutingServiceError(
        `Routing service response did not match the expected schema: ${parsed.error.message}`,
      );
    }
    return parsed.data;
  }

  health(): Promise<RoutingHealth> {
    return this.request("/health", healthSchema);
  }

  /** Rank indirect routes against the direct lane by exact landed cost (spec §3.4). */
  arbitrage(request: ArbitrageRequest): Promise<ArbitrageResponse> {
    return this.request("/routes/arbitrage", arbitrageResponseSchema, request);
  }

  /** Net landed cost, locked margin and VaR/ES under a hedging programme (spec §3.5). */
  hedge(request: HedgeRequest): Promise<HedgeResponse> {
    return this.request("/routes/hedge", hedgeResponseSchema, request);
  }
}

/**
 * The cheapest option that carries no compliance flag needing human review.
 * Returns null when every route found requires review, so callers must handle that explicitly
 * rather than silently shipping on a flagged origin claim.
 */
export function selectUsableOption(response: ArbitrageResponse): ArbitrageResponse["options"][number] | null {
  if (response.best_option_index === null) return null;
  return response.options[response.best_option_index] ?? null;
}
