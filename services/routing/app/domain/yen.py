"""K-shortest-path route search with exact re-scoring (spec §3.4).

Why this is not just ``nx.shortest_simple_paths``
-------------------------------------------------
True landed cost is path-dependent (see `landed_cost`), so it cannot be expressed as fixed edge
weights, and a shortest-path algorithm cannot optimise it directly. The spec's reference takes the
first K paths by a static weight and reports them, which ranks routes by a quantity that is not
the cost anyone pays.

This module instead runs a bounded search:

1. **Enumerate** node sequences with Yen's algorithm over an *admissible lower bound* — a weight
   guaranteed never to exceed true cost (`landed_cost.lower_bound_weight`). Yen yields them in
   non-decreasing lower-bound order.
2. **Score** each sequence exactly, choosing among parallel lanes per hop, and apply constraints.
3. **Bound out** the remainder: once K feasible routes are held and the next sequence's lower
   bound is no better than the K-th best *exact* cost, no unexplored route can beat it, because
   every later sequence has a lower bound at least as large and every route costs at least its
   own bound. The search then stops and the result is the true top-K.

When the enumeration budget is hit first the result is flagged ``budget_exhausted`` — still useful,
but no longer a proof. Callers that need the guarantee should check `RouteSearchResult.optimality`.
"""

from __future__ import annotations

import bisect
import itertools
from collections.abc import Iterator, Sequence

import networkx as nx

from .graph import TradeGraph
from .landed_cost import check_constraints, price_route
from .models import ComplianceFlag, Route, RouteConstraints, RouteSearchResult, TradeLane

#: Node sequences pulled from Yen before the search gives up on proving optimality.
DEFAULT_MAX_NODE_SEQUENCES = 2_000
#: Parallel-lane combinations scored per node sequence.
DEFAULT_MAX_LANE_COMBINATIONS = 512


def _lane_combinations(
    graph: TradeGraph,
    node_ids: Sequence[str],
    max_combinations: int,
) -> Iterator[tuple[TradeLane, ...]]:
    """Yield lane choices for each hop of `node_ids`, cheapest-bound options first.

    Realistic hops carry a handful of parallel lanes, so the product is small and exhaustive
    enumeration is exact. If it would exceed `max_combinations`, each hop is narrowed to its
    cheapest options; the result stays feasible but is no longer guaranteed optimal for that
    sequence, which is why the caller downgrades `optimality` when this triggers.
    """
    per_hop = [graph.lanes_between(origin, destination) for origin, destination in zip(node_ids, node_ids[1:])]
    if any(not options for options in per_hop):
        return

    total = 1
    for options in per_hop:
        total *= len(options)

    if total > max_combinations:
        width = max(1, round(max_combinations ** (1 / len(per_hop))))
        per_hop = [options[:width] for options in per_hop]

    yield from itertools.product(*per_hop)


def _combination_count(graph: TradeGraph, node_ids: Sequence[str]) -> int:
    total = 1
    for origin, destination in zip(node_ids, node_ids[1:]):
        total *= len(graph.lanes_between(origin, destination))
    return total


def k_shortest_routes(
    graph: TradeGraph,
    origin_node_id: str,
    destination_node_id: str,
    *,
    k: int = 3,
    constraints: RouteConstraints | None = None,
    max_node_sequences: int = DEFAULT_MAX_NODE_SEQUENCES,
    max_lane_combinations: int = DEFAULT_MAX_LANE_COMBINATIONS,
) -> RouteSearchResult:
    """Return up to `k` routes ordered by exact landed cost per unit, cheapest first."""
    if k < 1:
        raise ValueError("k must be >= 1")
    constraints = constraints or RouteConstraints()
    result = RouteSearchResult()

    if not graph.has_node(origin_node_id):
        raise KeyError(f"unknown origin node: {origin_node_id}")
    if not graph.has_node(destination_node_id):
        raise KeyError(f"unknown destination node: {destination_node_id}")
    if origin_node_id == destination_node_id:
        raise ValueError("origin and destination must differ")

    try:
        sequences = nx.shortest_simple_paths(
            graph.collapsed, origin_node_id, destination_node_id, weight="lb_weight"
        )
    except (nx.NetworkXNoPath, nx.NodeNotFound):
        return result

    goods_value = graph.basis.declared_value_origin
    best: list[Route] = []
    costs: list[float] = []  # parallel key list keeping `best` sorted for bisect.insort

    def record_rejection(violations: list[ComplianceFlag]) -> None:
        for flag in violations:
            result.rejected[flag.value] = result.rejected.get(flag.value, 0) + 1

    try:
        for node_ids in sequences:
            if result.node_sequences_examined >= max_node_sequences:
                result.optimality = "budget_exhausted"
                break
            result.node_sequences_examined += 1

            lower_bound_total = goods_value + graph.sequence_lower_bound(tuple(node_ids))
            if len(best) >= k and lower_bound_total >= costs[k - 1]:
                # Every remaining sequence has a bound at least this large, and no route costs
                # less than its own bound, so the held set is the true top-K.
                break

            if _combination_count(graph, node_ids) > max_lane_combinations:
                result.optimality = "budget_exhausted"

            for lanes in _lane_combinations(graph, node_ids, max_lane_combinations):
                result.lane_combinations_scored += 1
                route = price_route(lanes, graph.node_map, graph.basis)
                violations = check_constraints(route, graph.node_map, constraints)
                if violations:
                    record_rejection(violations)
                    continue
                position = bisect.bisect_left(costs, route.landed_cost_per_unit)
                if position >= k:
                    continue
                costs.insert(position, route.landed_cost_per_unit)
                best.insert(position, route)
                del costs[k:]
                del best[k:]
    except nx.NetworkXNoPath:  # pragma: no cover - generator exhaustion path
        pass

    result.routes = best
    return result


def cheapest_direct_route(
    graph: TradeGraph,
    origin_node_id: str,
    destination_node_id: str,
    constraints: RouteConstraints | None = None,
) -> Route | None:
    """The cheapest single-leg route, i.e. the direct-procurement baseline of spec §3.4.

    Returned even when it violates constraints other than exclusion, because the baseline is what
    indirect routing is measured against; callers compare it via `arbitrage.evaluate_arbitrage`.
    """
    constraints = constraints or RouteConstraints()
    lanes = graph.lanes_between(origin_node_id, destination_node_id)
    if not lanes:
        return None
    priced = [price_route((lane,), graph.node_map, graph.basis) for lane in lanes]
    allowed = [
        route
        for route in priced
        if ComplianceFlag.EXCLUDED_NODE not in check_constraints(route, graph.node_map, constraints)
    ]
    candidates = allowed or priced
    return min(candidates, key=lambda route: route.landed_cost_per_unit)
