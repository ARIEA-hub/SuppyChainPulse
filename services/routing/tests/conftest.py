"""Shared fixtures and reference implementations for the routing test suite."""

from __future__ import annotations

import itertools
import sys
from pathlib import Path

import networkx as nx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.domain.graph import TradeGraph  # noqa: E402
from app.domain.landed_cost import check_constraints, price_route  # noqa: E402
from app.domain.models import CostBasis, Route, RouteConstraints, TradeLane, TradeNode  # noqa: E402


@pytest.fixture
def basis() -> CostBasis:
    """100 per unit leaving the origin, FOB terms."""
    return CostBasis(declared_value_origin=100.0, units=1.0)


@pytest.fixture
def spec_nodes() -> list[TradeNode]:
    """The corridor from the spec §3.4 diagram: India, Mexico FTZ, UAE FTZ, USA."""
    return [
        TradeNode("IN", "Mumbai Works", "IND", "origin_supplier"),
        TradeNode("MX", "Monterrey FTZ", "MEX", "ftz_hub", ("USMCA_Eligible", "BABA_Compliant")),
        TradeNode("AE", "Jebel Ali FTZ", "ARE", "ftz_hub"),
        TradeNode("US", "Houston", "USA", "destination", ("BABA_Compliant",)),
    ]


@pytest.fixture
def spec_lanes() -> list[TradeLane]:
    """Direct India->USA at 25%, versus transformation (Mexico) and re-export (UAE) paths.

    The India->USA pair carries two parallel lanes (sea and air) so tests exercise the
    multigraph handling the spec's reference implementation loses.
    """
    return [
        TradeLane("L-direct-sea", "IN", "US", 8.0, 32, 0.25, mode="sea"),
        TradeLane("L-direct-air", "IN", "US", 40.0, 5, 0.25, mode="air"),
        TradeLane(
            "L-in-mx", "IN", "MX", 7.0, 28, 0.00,
            processing_cost_per_unit=6.0, hs_code_transformation=True, mode="sea",
        ),
        TradeLane("L-mx-us", "MX", "US", 2.0, 3, 0.00, mode="road"),
        TradeLane("L-in-ae", "IN", "AE", 3.0, 9, 0.00, processing_cost_per_unit=1.5, mode="sea"),
        TradeLane("L-ae-us", "AE", "US", 9.0, 24, 0.035, mode="sea"),
    ]


@pytest.fixture
def spec_graph(spec_nodes: list[TradeNode], spec_lanes: list[TradeLane], basis: CostBasis) -> TradeGraph:
    return TradeGraph(spec_nodes, spec_lanes, basis)


def brute_force_routes(
    graph: TradeGraph,
    origin_node_id: str,
    destination_node_id: str,
    constraints: RouteConstraints | None = None,
    *,
    max_depth: int = 8,
) -> list[Route]:
    """Price **every** simple path and lane combination, cheapest first.

    Deliberately naive and exponential. It is the ground truth the bounded search in
    `app.domain.yen` is checked against — if the two disagree, the pruning is wrong.
    """
    constraints = constraints or RouteConstraints()
    routes: list[Route] = []
    for node_ids in nx.all_simple_paths(
        graph.collapsed, origin_node_id, destination_node_id, cutoff=max_depth
    ):
        per_hop = [graph.lanes_between(u, v) for u, v in zip(node_ids, node_ids[1:])]
        for lanes in itertools.product(*per_hop):
            route = price_route(lanes, graph.node_map, graph.basis)
            if not check_constraints(route, graph.node_map, constraints):
                routes.append(route)
    return sorted(routes, key=lambda route: route.landed_cost_per_unit)
