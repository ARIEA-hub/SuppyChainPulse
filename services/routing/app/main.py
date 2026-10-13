"""SupplyChainPulse route-arbitrage microservice (spec §3.4, §3.5, §7.2, §9).

Serves the Supply Chain Director / Quantitative Analyst persona: multi-echelon route search over
the trade network, landed-cost arbitrage against direct procurement, FX and commodity hedging,
and Value-at-Risk.

The network can arrive two ways. Supply `graph` inline and the request is self-contained — no
database needed, which is what the test suite and the Node.js side use. Omit it and the network
is read from the Postgres tables the Next.js app owns.

Run locally::

    uvicorn app.main:app --reload --port 8000

Interactive OpenAPI 3.0 documentation is at ``/docs``.
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import numpy as np
from fastapi import Depends, FastAPI, HTTPException, Request, status

from .config import Settings, get_settings
from .db import TradeNetworkRepository
from .domain.arbitrage import evaluate_arbitrage
from .domain.graph import TradeGraph, build_trade_graph
from .domain.qubo import build_route_qubo, solve_qubo, to_ising
from .domain.traversal import compliance_chains, find_bottlenecks, min_hop_paths
from .finance.futures import CommodityExposure, FuturesContract
from .finance.hedging import FxHedgeSpec, evaluate_hedge
from .schemas import (
    ArbitrageOptionResponse,
    ArbitrageRequest,
    ArbitrageResponse,
    BottleneckRequest,
    BottleneckResponse,
    FuturesHedgeResponse,
    HealthResponse,
    HedgeRequest,
    HedgeResponse,
    NetworkSource,
    QuboRequest,
    QuboResponse,
    RouteResponse,
    SearchMetadata,
    VarResponse,
)

logger = logging.getLogger("supplychainpulse.routing")


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    """Open a Postgres pool when one is configured.

    A failure to connect is logged and tolerated: every endpoint still works with an inline
    graph, so a database outage degrades the service rather than taking it down.
    """
    settings = get_settings()
    app.state.repository = None
    if settings.database_configured:
        try:
            app.state.repository = await TradeNetworkRepository.connect(settings)
            logger.info("connected to trade-network database")
        except Exception:
            logger.exception("could not connect to the trade-network database; inline graphs only")
    else:
        logger.info("DATABASE_URL not set; serving inline graphs only")
    try:
        yield
    finally:
        if app.state.repository is not None:
            await app.state.repository.close()


app = FastAPI(
    title="SupplyChainPulse Routing & Arbitrage",
    version="1.0.0",
    summary="Multi-echelon trade route optimisation, landed-cost arbitrage and hedging.",
    description=__doc__,
    lifespan=lifespan,
)


def get_repository(request: Request) -> TradeNetworkRepository | None:
    return request.app.state.repository


async def build_graph(
    payload: NetworkSource,
    basis_payload,  # CostBasisPayload; untyped to keep this helper reusable across requests
    repository: TradeNetworkRepository | None,
) -> TradeGraph:
    """Build the trade graph from an inline payload or from the database."""
    basis = basis_payload.to_domain()

    if payload.graph is not None:
        graph = TradeGraph(
            [node.to_domain() for node in payload.graph.nodes],
            [lane.to_domain() for lane in payload.graph.lanes],
            basis,
        )
    else:
        if repository is None:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail=(
                    "No trade-network database is available. Supply the network inline via the "
                    "'graph' field, or configure DATABASE_URL."
                ),
            )
        nodes, lanes = await repository.load_network(country_codes=payload.country_codes)
        if not nodes:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="no trade nodes found")
        graph = build_trade_graph(nodes, lanes, basis)

    if not graph.lanes:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="the trade network contains no usable lanes",
        )
    return graph


def _require_nodes(graph: TradeGraph, *node_ids: str) -> None:
    missing = [node_id for node_id in node_ids if not graph.has_node(node_id)]
    if missing:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"unknown node id(s): {', '.join(missing)}",
        )


@app.get("/health", response_model=HealthResponse, tags=["ops"])
async def health(
    repository: TradeNetworkRepository | None = Depends(get_repository),
    settings: Settings = Depends(get_settings),
) -> HealthResponse:
    """Liveness and database reachability."""
    if repository is None:
        state = "not_configured" if not settings.database_configured else "unavailable"
        return HealthResponse(status="ok" if state == "not_configured" else "degraded", database=state)
    try:
        await repository.ping()
    except Exception as error:  # pragma: no cover - exercised only on a live outage
        logger.warning("database ping failed: %s", error)
        return HealthResponse(status="degraded", database="unavailable")
    return HealthResponse(status="ok", database="connected")


@app.post("/routes/arbitrage", response_model=ArbitrageResponse, tags=["routing"])
async def routes_arbitrage(
    request: ArbitrageRequest,
    repository: TradeNetworkRepository | None = Depends(get_repository),
) -> ArbitrageResponse:
    """Rank indirect routes against the direct lane by exact landed cost (spec §3.4).

    Candidates are enumerated with Yen's algorithm over an admissible lower bound and then priced
    exactly, so the ranking reflects true path-dependent cost. When
    `search.optimality` is ``"proven"``, the returned set is the real top-K.
    """
    graph = await build_graph(request, request.basis, repository)
    _require_nodes(graph, request.origin_node_id, request.destination_node_id)

    analysis = evaluate_arbitrage(
        graph,
        request.origin_node_id,
        request.destination_node_id,
        units=request.units,
        k=request.k,
        constraints=request.constraints.to_domain(),
        include_bottlenecks=request.include_bottlenecks,
    )

    options = [
        ArbitrageOptionResponse(
            route=RouteResponse.from_domain(option.route, request.units),
            savings_per_unit=option.savings_per_unit,
            savings_total=option.savings_total,
            savings_pct=option.savings_pct,
            additional_transit_days=option.additional_transit_days,
            duty_saved_per_unit=option.duty_saved_per_unit,
        )
        for option in analysis.options
    ]
    best = analysis.best_option
    best_index = analysis.options.index(best) if best is not None else None

    return ArbitrageResponse(
        origin_node_id=analysis.origin_node_id,
        destination_node_id=analysis.destination_node_id,
        units=analysis.units,
        baseline=RouteResponse.from_domain(analysis.baseline, request.units) if analysis.baseline else None,
        baseline_is_direct=analysis.baseline_is_direct,
        options=options,
        best_option_index=best_index,
        max_savings_total=analysis.max_savings_total,
        bottleneck_node_ids=list(analysis.bottleneck_node_ids),
        bottleneck_node_names=list(analysis.bottleneck_node_names),
        search=SearchMetadata(
            optimality=analysis.search.optimality,
            node_sequences_examined=analysis.search.node_sequences_examined,
            lane_combinations_scored=analysis.search.lane_combinations_scored,
            rejected=analysis.search.rejected,
        )
        if analysis.search
        else None,
        warnings=list(analysis.warnings),
    )


@app.post("/routes/hedge", response_model=HedgeResponse, tags=["risk"])
async def routes_hedge(
    request: HedgeRequest,
    repository: TradeNetworkRepository | None = Depends(get_repository),
    settings: Settings = Depends(get_settings),
) -> HedgeResponse:
    """Price a route under an FX and commodity hedging programme (spec §3.5).

    Returns the spec's Net Landed Cost, the locked margin, and Monte Carlo VaR/Expected Shortfall
    for the hedged and unhedged positions. `route_index` selects which route from the search to
    hedge; 0 is the cheapest.
    """
    graph = await build_graph(request, request.basis, repository)
    _require_nodes(graph, request.origin_node_id, request.destination_node_id)

    analysis = evaluate_arbitrage(
        graph,
        request.origin_node_id,
        request.destination_node_id,
        units=request.units,
        k=max(request.k, request.route_index + 1),
        constraints=request.constraints.to_domain(),
        include_bottlenecks=False,
    )
    if not analysis.options:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="no route connects these nodes under the supplied constraints",
        )
    if request.route_index >= len(analysis.options):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=f"route_index {request.route_index} is out of range; {len(analysis.options)} routes were found",
        )
    route = analysis.options[request.route_index].route

    fx_spec = None
    if request.fx is not None:
        fx_spec = FxHedgeSpec(
            pair=request.fx.pair,
            notional_foreign=request.fx.notional_foreign,
            spot=request.fx.spot,
            strike=request.fx.strike,
            volatility=request.fx.volatility,
            domestic_rate=request.fx.domestic_rate,
            foreign_rate=request.fx.foreign_rate,
            option_type=request.fx.option_type,
            barrier_type=request.fx.barrier_type,
            barrier=request.fx.barrier,
            rebate=request.fx.rebate,
        )

    exposure = contract = None
    if request.commodity is not None:
        exposure = CommodityExposure(
            commodity=request.commodity.commodity,
            quantity=request.commodity.quantity,
            spot_price=request.commodity.spot_price,
            volatility=request.commodity.volatility,
        )
        contract = FuturesContract(
            symbol=request.commodity.futures_symbol,
            price=request.commodity.futures_price,
            contract_size=request.commodity.contract_size,
            volatility=request.commodity.futures_volatility,
            correlation=request.commodity.correlation,
        )

    evaluation = evaluate_hedge(
        route,
        request.units,
        horizon_days=request.horizon_days,
        fx=fx_spec,
        commodity=exposure,
        futures=contract,
        hedge_ratio=request.commodity.hedge_ratio if request.commodity else None,
        revenue_total=request.revenue_total,
        confidence=request.confidence,
        simulations=request.simulations,
        correlation=request.factor_correlation,
        seed=settings.var_seed,
    )

    return HedgeResponse(
        route=RouteResponse.from_domain(route, request.units),
        units=evaluation.units,
        physical_landed_cost=evaluation.physical_landed_cost,
        fx_premium=evaluation.fx_premium,
        fx_option_value=evaluation.fx_option_value,
        fx_delta=evaluation.fx_delta,
        net_landed_cost=evaluation.net_landed_cost,
        worst_case_landed_cost=evaluation.worst_case_landed_cost,
        protection_is_capped=evaluation.protection_is_capped,
        commodity_hedge=FuturesHedgeResponse(
            symbol=evaluation.commodity_hedge.contract.symbol,
            hedge_ratio=evaluation.commodity_hedge.hedge_ratio,
            contracts=evaluation.commodity_hedge.contracts,
            hedged_quantity=evaluation.commodity_hedge.hedged_quantity,
            residual_quantity=evaluation.commodity_hedge.residual_quantity,
            variance_reduction=evaluation.commodity_hedge.variance_reduction,
            notional=evaluation.commodity_hedge.notional(),
        )
        if evaluation.commodity_hedge
        else None,
        unhedged_risk=VarResponse.model_validate(evaluation.unhedged_risk) if evaluation.unhedged_risk else None,
        hedged_risk=VarResponse.model_validate(evaluation.hedged_risk) if evaluation.hedged_risk else None,
        parametric_risk=VarResponse.model_validate(evaluation.parametric_risk)
        if evaluation.parametric_risk
        else None,
        locked_margin_pct=evaluation.locked_margin_pct,
        unhedged_margin_pct=evaluation.unhedged_margin_pct,
        warnings=list(evaluation.warnings),
    )


@app.post("/routes/qubo", response_model=QuboResponse, tags=["routing"])
async def routes_qubo(
    request: QuboRequest,
    repository: TradeNetworkRepository | None = Depends(get_repository),
) -> QuboResponse:
    """Build the QUBO form of route selection, and optionally solve it classically (spec §3.5).

    This is the matrix a QAOA circuit or quantum annealer consumes. No quantum backend runs here;
    the classical solver exists to make the formulation verifiable. For a single shortest path,
    `/routes/arbitrage` is both exact and faster.
    """
    graph = await build_graph(request, request.basis, repository)
    _require_nodes(graph, request.origin_node_id, request.destination_node_id)

    problem = build_route_qubo(
        graph,
        request.origin_node_id,
        request.destination_node_id,
        penalty=request.penalty,
        required_node_attributes=frozenset(request.required_node_attributes),
    )
    response = QuboResponse(
        variables=problem.size,
        lane_ids=[lane.id for lane in problem.lanes],
        offset=problem.offset,
        penalty=problem.penalty,
        matrix=np.triu(problem.matrix).tolist() if request.include_matrix else None,
    )
    if request.include_ising:
        ising = to_ising(problem)
        response.ising_h = ising.h.tolist()
        response.ising_j = np.triu(ising.J, 1).tolist()
        response.ising_offset = ising.offset
    if not request.solve:
        return response

    solution = solve_qubo(problem, request.origin_node_id, request.destination_node_id, seed=request.seed)
    response.assignment = list(solution.assignment)
    response.energy = solution.energy
    response.selected_lane_ids = [lane.id for lane in solution.lanes]
    response.node_sequence = list(solution.node_sequence)
    response.is_valid_path = solution.is_valid_path
    response.method = solution.method
    response.evaluations = solution.evaluations
    response.violations = list(solution.violations)
    return response


@app.post("/analysis/bottlenecks", response_model=BottleneckResponse, tags=["analysis"])
async def analysis_bottlenecks(
    request: BottleneckRequest,
    repository: TradeNetworkRepository | None = Depends(get_repository),
) -> BottleneckResponse:
    """Structural analysis of the corridor (spec §3.4 traversal rules).

    Reports the nodes every route depends on, the fewest-hop paths (BFS), and the chains that
    satisfy a compliance requirement end to end (DFS).
    """
    graph = await build_graph(request, request.basis, repository)
    _require_nodes(graph, request.origin_node_id, request.destination_node_id)

    hop_paths = min_hop_paths(graph, request.origin_node_id, request.destination_node_id)
    chains = compliance_chains(
        graph,
        request.origin_node_id,
        request.destination_node_id,
        frozenset(request.required_node_attributes),
    )
    bottlenecks = find_bottlenecks(graph, request.origin_node_id, request.destination_node_id)

    return BottleneckResponse(
        bottleneck_node_ids=[node.id for node in bottlenecks],
        bottleneck_node_names=[node.node_name for node in bottlenecks],
        min_hop_paths=[list(path) for path in hop_paths],
        min_hop_count=(len(hop_paths[0]) - 1) if hop_paths else None,
        compliance_chains=[list(chain) for chain in chains],
    )
