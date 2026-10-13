"""Route search: correctness against brute force, parallel lanes, constraints and the optimality proof."""

from __future__ import annotations

import random

import pytest

from app.domain.graph import TradeGraph
from app.domain.models import ComplianceFlag, CostBasis, RouteConstraints, TradeLane, TradeNode
from app.domain.yen import cheapest_direct_route, k_shortest_routes

from .conftest import brute_force_routes


class TestAgainstBruteForce:
    """The bounded search must return exactly what exhaustive enumeration returns."""

    def test_matches_on_the_spec_corridor(self, spec_graph: TradeGraph) -> None:
        expected = brute_force_routes(spec_graph, "IN", "US")

        result = k_shortest_routes(spec_graph, "IN", "US", k=len(expected))

        assert [r.lane_ids for r in result.routes] == [r.lane_ids for r in expected]
        assert result.optimality == "proven"

    @pytest.mark.parametrize("k", [1, 2, 3, 4, 5])
    def test_returns_the_true_top_k_for_every_k(self, spec_graph: TradeGraph, k: int) -> None:
        expected = brute_force_routes(spec_graph, "IN", "US")[:k]

        routes = k_shortest_routes(spec_graph, "IN", "US", k=k).routes

        assert [r.landed_cost_per_unit for r in routes] == pytest.approx(
            [r.landed_cost_per_unit for r in expected]
        )

    @pytest.mark.parametrize("seed", range(12))
    def test_matches_on_randomly_generated_networks(self, seed: int) -> None:
        """Random graphs with FTZs, parallel lanes and processing — the cases hand-built
        fixtures miss. Any divergence from brute force means the pruning dropped a real route."""
        rng = random.Random(seed)
        count = rng.randint(4, 7)
        nodes = [
            TradeNode(
                f"N{i}",
                f"Node {i}",
                rng.choice(["IND", "MEX", "ARE", "VNM", "USA"]),
                rng.choice(["origin_supplier", "ftz_hub", "processing_plant", "destination"]),
            )
            for i in range(count)
        ]
        lanes: list[TradeLane] = []
        for i in range(count):
            for j in range(count):
                if i == j or rng.random() > 0.55:
                    continue
                for parallel in range(rng.randint(1, 2)):
                    lanes.append(
                        TradeLane(
                            id=f"L{i}-{j}-{parallel}",
                            origin_node_id=f"N{i}",
                            destination_node_id=f"N{j}",
                            freight_cost_per_unit=round(rng.uniform(1, 30), 2),
                            transit_days=rng.randint(1, 30),
                            tariff_rate=round(rng.choice([0.0, 0.02, 0.05, 0.1, 0.25]), 4),
                            processing_cost_per_unit=round(rng.choice([0.0, 0.0, 5.0, 12.0]), 2),
                            hs_code_transformation=rng.random() < 0.4,
                        )
                    )
        graph = TradeGraph(nodes, lanes, CostBasis(declared_value_origin=100.0))
        if not graph.collapsed.has_node("N0") or not graph.collapsed.has_node(f"N{count - 1}"):
            pytest.skip("generated graph lacks endpoints")

        expected = brute_force_routes(graph, "N0", f"N{count - 1}")
        if not expected:
            pytest.skip("generated graph has no route between the endpoints")

        result = k_shortest_routes(graph, "N0", f"N{count - 1}", k=3)

        assert [r.landed_cost_per_unit for r in result.routes] == pytest.approx(
            [r.landed_cost_per_unit for r in expected[:3]]
        )

    @pytest.mark.parametrize("seed", range(8))
    def test_matches_brute_force_under_a_transit_constraint(self, seed: int) -> None:
        rng = random.Random(1000 + seed)
        count = 5
        nodes = [TradeNode(f"N{i}", f"Node {i}", "USA", "processing_plant") for i in range(count)]
        lanes = [
            TradeLane(
                f"L{i}-{j}",
                f"N{i}",
                f"N{j}",
                round(rng.uniform(1, 20), 2),
                rng.randint(1, 20),
                round(rng.choice([0.0, 0.05, 0.2]), 4),
                processing_cost_per_unit=round(rng.choice([0.0, 8.0]), 2),
            )
            for i in range(count)
            for j in range(count)
            if i != j and rng.random() < 0.6
        ]
        graph = TradeGraph(nodes, lanes, CostBasis(declared_value_origin=100.0))
        constraints = RouteConstraints(max_transit_days=25)
        expected = brute_force_routes(graph, "N0", "N4", constraints)
        if not expected:
            pytest.skip("no feasible route")

        routes = k_shortest_routes(graph, "N0", "N4", k=3, constraints=constraints).routes

        assert [r.landed_cost_per_unit for r in routes] == pytest.approx(
            [r.landed_cost_per_unit for r in expected[:3]]
        )
        assert all(r.total_transit_days <= 25 for r in routes)


class TestParallelLanes:
    """The spec's reference builds a DiGraph, which silently keeps only one lane per pair."""

    def test_both_parallel_lanes_survive_into_the_graph(self, spec_graph: TradeGraph) -> None:
        lanes = spec_graph.lanes_between("IN", "US")

        assert {lane.id for lane in lanes} == {"L-direct-sea", "L-direct-air"}

    def test_the_search_picks_the_cheaper_parallel_lane(self, spec_graph: TradeGraph) -> None:
        direct = cheapest_direct_route(spec_graph, "IN", "US")

        assert direct is not None
        assert direct.lane_ids == ("L-direct-sea",)

    def test_a_transit_limit_switches_to_the_faster_parallel_lane(self, spec_graph: TradeGraph) -> None:
        """Air freight costs more but is the only lane inside a 7-day limit."""
        result = k_shortest_routes(
            spec_graph, "IN", "US", k=3, constraints=RouteConstraints(max_transit_days=7)
        )

        assert [r.lane_ids for r in result.routes] == [("L-direct-air",)]
        assert result.rejected[ComplianceFlag.LEAD_TIME_EXCEEDED.value] >= 1


class TestSearchBehaviour:
    def test_orders_routes_by_exact_cost_not_by_the_bound(self, spec_graph: TradeGraph) -> None:
        routes = k_shortest_routes(spec_graph, "IN", "US", k=4).routes
        costs = [route.landed_cost_per_unit for route in routes]

        assert costs == sorted(costs)
        assert routes[0].node_names == ("Mumbai Works", "Monterrey FTZ", "Houston")

    def test_reports_proven_optimality_when_the_bound_closes(self, spec_graph: TradeGraph) -> None:
        result = k_shortest_routes(spec_graph, "IN", "US", k=2)

        assert result.optimality == "proven"
        # The bound stops the search early rather than enumerating every path.
        assert result.node_sequences_examined <= 3

    def test_reports_budget_exhausted_when_the_cap_bites(self, spec_graph: TradeGraph) -> None:
        result = k_shortest_routes(spec_graph, "IN", "US", k=4, max_node_sequences=1)

        assert result.optimality == "budget_exhausted"

    def test_counts_rejections_by_reason(self, spec_graph: TradeGraph) -> None:
        result = k_shortest_routes(
            spec_graph, "IN", "US", k=4, constraints=RouteConstraints(excluded_node_ids=frozenset({"AE"}))
        )

        assert result.rejected.get(ComplianceFlag.EXCLUDED_NODE.value) == 1
        assert all("AE" not in route.node_ids for route in result.routes)

    def test_returns_nothing_when_no_path_exists(self, basis: CostBasis) -> None:
        nodes = [TradeNode("A", "A", "IND"), TradeNode("B", "B", "USA"), TradeNode("C", "C", "MEX")]
        graph = TradeGraph(nodes, [TradeLane("L", "A", "B", 1.0, 1, 0.0)], basis)

        result = k_shortest_routes(graph, "A", "C", k=3)

        assert result.routes == []
        assert result.baseline is None

    def test_rejects_invalid_endpoints(self, spec_graph: TradeGraph) -> None:
        with pytest.raises(KeyError, match="unknown origin"):
            k_shortest_routes(spec_graph, "NOPE", "US")
        with pytest.raises(KeyError, match="unknown destination"):
            k_shortest_routes(spec_graph, "IN", "NOPE")
        with pytest.raises(ValueError, match="must differ"):
            k_shortest_routes(spec_graph, "IN", "IN")
        with pytest.raises(ValueError, match="k must be"):
            k_shortest_routes(spec_graph, "IN", "US", k=0)

    def test_drops_lanes_whose_endpoints_were_not_supplied(self, basis: CostBasis) -> None:
        """A partial node fetch must not produce a graph that raises mid-search."""
        nodes = [TradeNode("A", "A", "IND"), TradeNode("B", "B", "USA")]
        lanes = [TradeLane("L1", "A", "B", 1.0, 1, 0.0), TradeLane("L2", "A", "GHOST", 1.0, 1, 0.0)]

        graph = TradeGraph(nodes, lanes, basis)

        assert set(graph.lanes) == {"L1"}


class TestCheapestDirect:
    def test_returns_none_when_no_direct_lane_exists(self, spec_graph: TradeGraph) -> None:
        assert cheapest_direct_route(spec_graph, "IN", "AE") is not None
        assert cheapest_direct_route(spec_graph, "MX", "AE") is None

    def test_baseline_is_reported_even_when_it_breaches_a_transit_limit(self, spec_graph: TradeGraph) -> None:
        """Indirect savings are meaningless without the direct lane to measure against."""
        direct = cheapest_direct_route(
            spec_graph, "IN", "US", RouteConstraints(max_transit_days=1)
        )

        assert direct is not None
        assert direct.total_transit_days > 1
