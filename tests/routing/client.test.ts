import { describe, expect, it, vi } from "vitest";
import {
  RoutingClient,
  RoutingServiceError,
  selectUsableOption,
  type ArbitrageResponse,
} from "@/lib/routing/client";

const route = {
  node_ids: ["IN", "MX", "US"],
  node_names: ["Mumbai Works", "Monterrey FTZ", "Houston"],
  lane_ids: ["L-in-mx", "L-mx-us"],
  legs: [
    {
      lane_id: "L-in-mx", from_node_name: "Mumbai Works", to_node_name: "Monterrey FTZ", mode: "sea",
      freight: 7, processing: 6, duty: 0, duty_base: 100, tariff_rate: 0, transit_days: 28,
      duty_deferred: true, hs_code_transformation: true,
    },
  ],
  landed_cost_per_unit: 115,
  total_landed_cost: 1_150_000,
  total_transit_days: 31,
  total_freight: 9,
  total_processing: 6,
  total_duty: 0,
  effective_tariff_rate: 0,
  hop_count: 2,
  is_direct: false,
  requires_review: false,
  compliance_flags: [],
  compliance_notes: [],
};

const arbitrageBody: ArbitrageResponse = {
  origin_node_id: "IN",
  destination_node_id: "US",
  units: 10_000,
  baseline: { ...route, landed_cost_per_unit: 133, is_direct: true, hop_count: 1 },
  baseline_is_direct: true,
  options: [
    { route, savings_per_unit: 18, savings_total: 180_000, savings_pct: 13.5, additional_transit_days: -1, duty_saved_per_unit: 25 },
  ],
  best_option_index: 0,
  max_savings_total: 180_000,
  bottleneck_node_ids: [],
  bottleneck_node_names: [],
  search: { optimality: "proven", node_sequences_examined: 3, lane_combinations_scored: 4, rejected: {} },
  warnings: [],
};

function fakeFetch(status: number, body: unknown) {
  return vi.fn(async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

const request = {
  origin_node_id: "IN",
  destination_node_id: "US",
  basis: { declared_value_origin: 100 },
  units: 10_000,
};

describe("RoutingClient", () => {
  it("posts the request and parses the response", async () => {
    const fetchImpl = fakeFetch(200, arbitrageBody);
    const client = new RoutingClient({ baseUrl: "http://routing:8000", fetchImpl: fetchImpl as never });

    const result = await client.arbitrage(request);

    expect(result.options[0].savings_total).toBe(180_000);
    expect(result.search?.optimality).toBe("proven");
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://routing:8000/routes/arbitrage");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toMatchObject(request);
  });

  it("strips a trailing slash from the base URL", async () => {
    const fetchImpl = fakeFetch(200, { status: "ok", database: "connected" });
    await new RoutingClient({ baseUrl: "http://routing:8000/", fetchImpl: fetchImpl as never }).health();

    expect((fetchImpl.mock.calls[0] as unknown as [string])[0]).toBe("http://routing:8000/health");
  });

  it("surfaces the FastAPI detail message on an error status", async () => {
    const fetchImpl = fakeFetch(404, { detail: "unknown node id(s): NOWHERE" });
    const client = new RoutingClient({ fetchImpl: fetchImpl as never });

    const failure = await client.arbitrage(request).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(RoutingServiceError);
    expect((failure as RoutingServiceError).status).toBe(404);
    expect((failure as RoutingServiceError).message).toContain("NOWHERE");
  });

  it("rejects a response whose shape does not match the contract", async () => {
    const fetchImpl = fakeFetch(200, { ...arbitrageBody, options: "not-an-array" });
    const client = new RoutingClient({ fetchImpl: fetchImpl as never });

    await expect(client.arbitrage(request)).rejects.toThrow(/did not match the expected schema/);
  });

  it("wraps a network failure rather than leaking the raw error", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const client = new RoutingClient({ fetchImpl: fetchImpl as never });

    const failure = await client.health().catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(RoutingServiceError);
    expect((failure as RoutingServiceError).message).toContain("unreachable");
    expect((failure as RoutingServiceError).cause).toBeInstanceOf(TypeError);
  });

  it("times out instead of hanging", async () => {
    const fetchImpl = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        }),
    );
    const client = new RoutingClient({ fetchImpl: fetchImpl as never, timeoutMs: 20 });

    await expect(client.health()).rejects.toThrow(/timed out after 20ms/);
  });
});

describe("selectUsableOption", () => {
  it("returns the option the service marked best", () => {
    expect(selectUsableOption(arbitrageBody)?.savings_total).toBe(180_000);
  });

  it("returns null when every route needs review, rather than a flagged one", () => {
    const flagged: ArbitrageResponse = {
      ...arbitrageBody,
      best_option_index: null,
      options: [
        {
          ...arbitrageBody.options[0],
          route: { ...route, requires_review: true, compliance_flags: ["unsubstantiated_origin_claim"] },
        },
      ],
    };

    expect(selectUsableOption(flagged)).toBeNull();
  });
});
