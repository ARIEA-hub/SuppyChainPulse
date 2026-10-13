"""QUBO formulation, graph traversal analyses and the arbitrage orchestrator."""

from __future__ import annotations

import numpy as np
import pytest

from app.domain.arbitrage import evaluate_arbitrage
from app.domain.graph import TradeGraph, build_trade_graph
from app.domain.models import CostBasis, RouteConstraints, TradeLane, TradeNode
from app.domain.qubo import (
    IsingModel,
    build_route_qubo,
    ground_state_energy,
    hamiltonian_diagonal,
    solve_qubo,
    to_ising,
)
from app.domain.traversal import (
    compliance_chains,
    find_bottlenecks,
    iter_simple_paths,
    min_hop_paths,
    reachable_nodes,
)
from app.domain.yen import k_shortest_routes


class TestQubo:
    def test_finds_the_same_optimum_as_the_route_search(self, spec_graph: TradeGraph) -> None:
        """Two unrelated algorithms agreeing is strong evidence both are right."""
        problem = build_route_qubo(spec_graph, "IN", "US")
        solution = solve_qubo(problem, "IN", "US")
        expected = k_shortest_routes(spec_graph, "IN", "US", k=1).routes[0]

        assert solution.is_valid_path
        assert solution.node_sequence == expected.node_ids
        assert {lane.id for lane in solution.lanes} == set(expected.lane_ids)

    def test_one_binary_variable_per_lane(self, spec_graph: TradeGraph) -> None:
        problem = build_route_qubo(spec_graph, "IN", "US")

        assert problem.size == len(spec_graph.lanes)
        assert problem.matrix.shape == (problem.size, problem.size)

    def test_energy_of_a_valid_path_equals_its_lower_bound_cost(self, spec_graph: TradeGraph) -> None:
        """With flow satisfied, the penalty terms cancel and only the objective remains."""
        problem = build_route_qubo(spec_graph, "IN", "US")
        lane_index = {lane.id: index for index, lane in enumerate(problem.lanes)}
        assignment = [0] * problem.size
        for lane_id in ("L-in-mx", "L-mx-us"):
            assignment[lane_index[lane_id]] = 1

        energy = problem.energy(assignment)

        # freight 7 + processing 6 + duty 0 (FTZ), then freight 2 + duty 0 (USMCA).
        assert energy == pytest.approx(15.0)

    def test_an_infeasible_assignment_costs_more_than_any_feasible_one(self, spec_graph: TradeGraph) -> None:
        problem = build_route_qubo(spec_graph, "IN", "US")
        lane_index = {lane.id: index for index, lane in enumerate(problem.lanes)}
        feasible = [0] * problem.size
        feasible[lane_index["L-direct-sea"]] = 1
        dangling = [0] * problem.size
        dangling[lane_index["L-in-mx"]] = 1  # reaches Mexico and stops

        assert problem.energy(dangling) > problem.energy(feasible)

    def test_selecting_nothing_is_penalised(self, spec_graph: TradeGraph) -> None:
        problem = build_route_qubo(spec_graph, "IN", "US")

        assert problem.energy([0] * problem.size) > problem.energy(
            [1 if lane.id == "L-direct-sea" else 0 for lane in problem.lanes]
        )

    def test_a_compliance_requirement_redirects_the_solution(self, spec_graph: TradeGraph) -> None:
        """Jebel Ali carries no BABA attribute, so requiring it must steer away from that node."""
        problem = build_route_qubo(
            spec_graph, "IN", "US", required_node_attributes=frozenset({"BABA_Compliant"})
        )
        solution = solve_qubo(problem, "IN", "US")

        assert solution.is_valid_path
        assert "AE" not in solution.node_sequence

    def test_rejects_an_assignment_of_the_wrong_length(self, spec_graph: TradeGraph) -> None:
        problem = build_route_qubo(spec_graph, "IN", "US")

        with pytest.raises(ValueError, match="length"):
            problem.energy([1, 0])

    def test_simulated_annealing_matches_exhaustive_on_a_larger_network(self) -> None:
        """Forces the heuristic branch, then checks it against the exact answer."""
        count = 7
        nodes = [TradeNode(f"N{i}", f"Node {i}", "USA", "processing_plant") for i in range(count)]
        lanes = [
            TradeLane(f"L{i}-{i + 1}", f"N{i}", f"N{i + 1}", float(i + 1), 2, 0.0) for i in range(count - 1)
        ]
        lanes.append(TradeLane("L-skip", "N0", f"N{count - 1}", 40.0, 1, 0.0))
        graph = TradeGraph(nodes, lanes, CostBasis(declared_value_origin=100.0))
        problem = build_route_qubo(graph, "N0", f"N{count - 1}")

        exact = solve_qubo(problem, "N0", f"N{count - 1}", max_exhaustive_bits=32)
        annealed = solve_qubo(problem, "N0", f"N{count - 1}", max_exhaustive_bits=0, seed=3)

        assert exact.method == "exhaustive"
        assert annealed.method == "simulated_annealing"
        assert annealed.energy == pytest.approx(exact.energy)

    def test_handles_a_graph_with_no_lanes(self, basis: CostBasis) -> None:
        graph = TradeGraph([TradeNode("A", "A", "IND"), TradeNode("B", "B", "USA")], [], basis)
        problem = build_route_qubo(graph, "A", "B")

        solution = solve_qubo(problem, "A", "B")

        assert problem.size == 0
        assert solution.is_valid_path is False

    def test_rejects_unknown_endpoints(self, spec_graph: TradeGraph) -> None:
        with pytest.raises(KeyError):
            build_route_qubo(spec_graph, "IN", "NOWHERE")


class TestIsingAndHamiltonian:
    """The hand-off surface to a quantum backend: the Ising form and the exact reference energy."""

    def test_ising_energy_matches_the_qubo_for_every_assignment(self, spec_graph: TradeGraph) -> None:
        problem = build_route_qubo(spec_graph, "IN", "US")
        ising = to_ising(problem)
        rng = np.random.default_rng(0)

        for _ in range(200):
            bits = rng.integers(0, 2, problem.size)
            spins = IsingModel.bits_to_spins(bits)
            assert ising.energy(spins) == pytest.approx(problem.energy(bits))

    def test_the_spin_and_bit_mappings_invert_each_other(self, spec_graph: TradeGraph) -> None:
        bits = np.array([1, 0, 1, 1, 0, 0])

        assert np.array_equal(IsingModel.spins_to_bits(IsingModel.bits_to_spins(bits)), bits)
        assert np.array_equal(IsingModel.bits_to_spins(bits), np.array([-1, 1, -1, -1, 1, 1]))

    def test_the_hamiltonian_diagonal_enumerates_every_basis_state(self, spec_graph: TradeGraph) -> None:
        problem = build_route_qubo(spec_graph, "IN", "US")

        diagonal = hamiltonian_diagonal(problem)

        assert diagonal.shape == (1 << problem.size,)
        # Spot-check a few states against the QUBO's own energy function.
        for index in (0, 1, 5, 42, (1 << problem.size) - 1):
            bits = [(index >> bit) & 1 for bit in range(problem.size)]
            assert diagonal[index] == pytest.approx(problem.energy(bits))

    def test_the_ground_state_is_the_route_the_search_finds(self, spec_graph: TradeGraph) -> None:
        """The exact reference a QAOA run would be scored against."""
        problem = build_route_qubo(spec_graph, "IN", "US")

        energy, assignment = ground_state_energy(problem)

        expected = k_shortest_routes(spec_graph, "IN", "US", k=1).routes[0]
        assert {lane.id for lane in problem.selected_lanes(assignment)} == set(expected.lane_ids)
        assert energy == pytest.approx(solve_qubo(problem, "IN", "US").energy)

    def test_refuses_to_build_an_oversized_hamiltonian(self, spec_graph: TradeGraph) -> None:
        problem = build_route_qubo(spec_graph, "IN", "US")

        with pytest.raises(ValueError, match="raise max_bits deliberately"):
            hamiltonian_diagonal(problem, max_bits=3)

    def test_handles_an_empty_problem(self, basis: CostBasis) -> None:
        graph = TradeGraph([TradeNode("A", "A", "IND"), TradeNode("B", "B", "USA")], [], basis)
        problem = build_route_qubo(graph, "A", "B")

        ising = to_ising(problem)

        assert ising.size == 0
        assert ising.offset == pytest.approx(problem.offset)


class TestTraversal:
    def test_min_hop_paths_finds_the_direct_lane(self, spec_graph: TradeGraph) -> None:
        paths = min_hop_paths(spec_graph, "IN", "US")

        assert paths == [("IN", "US")]

    def test_min_hop_paths_returns_all_ties(self, basis: CostBasis) -> None:
        nodes = [TradeNode(n, n, "USA") for n in ("A", "B", "C", "D")]
        lanes = [
            TradeLane("L1", "A", "B", 1.0, 1, 0.0),
            TradeLane("L2", "A", "C", 1.0, 1, 0.0),
            TradeLane("L3", "B", "D", 1.0, 1, 0.0),
            TradeLane("L4", "C", "D", 1.0, 1, 0.0),
        ]
        graph = TradeGraph(nodes, lanes, basis)

        paths = min_hop_paths(graph, "A", "D")

        assert sorted(paths) == [("A", "B", "D"), ("A", "C", "D")]

    def test_bottlenecks_are_the_nodes_every_route_needs(self, basis: CostBasis) -> None:
        nodes = [TradeNode(n, n, "USA") for n in ("A", "M", "B")]
        lanes = [TradeLane("L1", "A", "M", 1.0, 1, 0.0), TradeLane("L2", "M", "B", 1.0, 1, 0.0)]
        graph = TradeGraph(nodes, lanes, basis)

        assert [node.id for node in find_bottlenecks(graph, "A", "B")] == ["M"]

    def test_no_bottleneck_when_an_alternative_exists(self, spec_graph: TradeGraph) -> None:
        """The spec corridor offers direct, Mexico and UAE options, so nothing is a chokepoint."""
        assert find_bottlenecks(spec_graph, "IN", "US") == []

    def test_compliance_chains_exclude_non_compliant_nodes(self, spec_graph: TradeGraph) -> None:
        chains = compliance_chains(spec_graph, "IN", "US", frozenset({"BABA_Compliant"}))

        assert ("IN", "MX", "US") in chains
        assert all("AE" not in chain for chain in chains)

    def test_compliance_chains_empty_when_nothing_qualifies(self, spec_graph: TradeGraph) -> None:
        assert compliance_chains(spec_graph, "IN", "US", frozenset({"NONEXISTENT"})) == []

    def test_reachable_nodes_respects_exclusions(self, spec_graph: TradeGraph) -> None:
        everything = reachable_nodes(spec_graph, "IN", RouteConstraints())
        without_mexico = reachable_nodes(spec_graph, "IN", RouteConstraints(excluded_node_ids=frozenset({"MX"})))

        assert everything == {"IN", "MX", "AE", "US"}
        assert "MX" not in without_mexico

    def test_iter_simple_paths_enumerates_every_corridor(self, spec_graph: TradeGraph) -> None:
        paths = set(iter_simple_paths(spec_graph, "IN", "US"))

        assert paths == {("IN", "US"), ("IN", "MX", "US"), ("IN", "AE", "US")}

    def test_traversals_tolerate_unknown_nodes(self, spec_graph: TradeGraph) -> None:
        assert min_hop_paths(spec_graph, "GHOST", "US") == []
        assert find_bottlenecks(spec_graph, "GHOST", "US") == []
        assert compliance_chains(spec_graph, "GHOST", "US", frozenset()) == []
        assert reachable_nodes(spec_graph, "GHOST", RouteConstraints()) == set()


class TestArbitrage:
    def test_measures_savings_against_the_direct_lane(self, spec_graph: TradeGraph) -> None:
        analysis = evaluate_arbitrage(spec_graph, "IN", "US", units=10_000, k=4)

        assert analysis.baseline_is_direct
        assert analysis.baseline is not None
        assert analysis.baseline.landed_cost_per_unit == pytest.approx(133.0)

        best = analysis.options[0]
        assert best.route.node_names == ("Mumbai Works", "Monterrey FTZ", "Houston")
        assert best.route.landed_cost_per_unit == pytest.approx(115.0)
        assert best.savings_per_unit == pytest.approx(18.0)
        assert best.savings_total == pytest.approx(180_000.0)
        assert best.duty_saved_per_unit == pytest.approx(25.0)

    def test_best_option_skips_routes_needing_review(self, spec_graph: TradeGraph) -> None:
        analysis = evaluate_arbitrage(spec_graph, "IN", "US", k=4)
        flagged = [option for option in analysis.options if option.route.requires_review]

        assert flagged, "the UAE re-export route should be flagged"
        assert analysis.best_option is not None
        assert analysis.best_option.route.requires_review is False
        assert any("substantial transformation" in warning for warning in analysis.warnings)

    def test_reports_when_cheaper_routes_were_rejected_on_lead_time(self, spec_graph: TradeGraph) -> None:
        analysis = evaluate_arbitrage(
            spec_graph, "IN", "US", k=3, constraints=RouteConstraints(max_transit_days=7)
        )

        assert any("transit limit" in warning for warning in analysis.warnings)

    def test_handles_an_unreachable_destination(self, basis: CostBasis) -> None:
        nodes = [TradeNode("A", "A", "IND"), TradeNode("B", "B", "USA"), TradeNode("C", "C", "MEX")]
        graph = TradeGraph(nodes, [TradeLane("L", "A", "B", 1.0, 1, 0.0)], basis)

        analysis = evaluate_arbitrage(graph, "A", "C")

        assert analysis.baseline is None
        assert analysis.options == []
        assert "No route connects" in analysis.warnings[0]

    def test_falls_back_to_the_cheapest_route_when_no_direct_lane_exists(self, basis: CostBasis) -> None:
        nodes = [TradeNode(n, n, "USA") for n in ("A", "M", "B")]
        lanes = [TradeLane("L1", "A", "M", 1.0, 1, 0.0), TradeLane("L2", "M", "B", 1.0, 1, 0.0)]
        graph = TradeGraph(nodes, lanes, basis)

        analysis = evaluate_arbitrage(graph, "A", "B")

        assert analysis.baseline_is_direct is False
        assert any("No direct lane" in warning for warning in analysis.warnings)

    def test_warns_about_corridor_bottlenecks(self, basis: CostBasis) -> None:
        nodes = [TradeNode(n, f"{n} Hub", "USA") for n in ("A", "M", "B")]
        lanes = [TradeLane("L1", "A", "M", 1.0, 1, 0.0), TradeLane("L2", "M", "B", 1.0, 1, 0.0)]
        graph = TradeGraph(nodes, lanes, basis)

        analysis = evaluate_arbitrage(graph, "A", "B")

        assert analysis.bottleneck_node_ids == ("M",)
        assert any("Every route depends on" in warning for warning in analysis.warnings)


class TestBuildFromRawRows:
    def test_accepts_database_style_mappings(self, basis: CostBasis) -> None:
        """Mirrors the shape `db.TradeNetworkRepository.load_network` returns."""
        nodes = [
            {"id": "n1", "node_name": "Mumbai", "country_code": "IND",
             "facility_type": "origin_supplier", "compliance_attributes": []},
            {"id": "n2", "node_name": "Houston", "country_code": "USA",
             "facility_type": "destination", "compliance_attributes": ["BABA_Compliant"]},
        ]
        lanes = [
            {"id": "l1", "origin_node_id": "n1", "destination_node_id": "n2",
             "freight_cost_per_unit": 8.0, "transit_days": 32, "tariff_rate": 0.25,
             "processing_cost_per_unit": 0.0, "hs_code_transformation": False},
        ]

        graph = build_trade_graph(nodes, lanes, basis)

        assert graph.nodes["n2"].has_attribute("BABA_Compliant")
        assert k_shortest_routes(graph, "n1", "n2", k=1).routes[0].landed_cost_per_unit == pytest.approx(133.0)

    def test_tolerates_null_optional_columns(self, basis: CostBasis) -> None:
        nodes = [
            {"id": "n1", "node_name": "A", "country_code": "IND", "facility_type": None,
             "compliance_attributes": None},
            {"id": "n2", "node_name": "B", "country_code": "USA", "facility_type": None,
             "compliance_attributes": None},
        ]
        lanes = [
            {"id": "l1", "origin_node_id": "n1", "destination_node_id": "n2",
             "freight_cost_per_unit": 1.0, "transit_days": 1, "tariff_rate": 0.0,
             "processing_cost_per_unit": None, "hs_code_transformation": None},
        ]

        graph = build_trade_graph(nodes, lanes, basis)

        assert graph.lanes["l1"].processing_cost_per_unit == 0.0
        assert graph.nodes["n1"].compliance_attributes == ()


class TestQuboMatrixShape:
    def test_matrix_is_upper_triangular_after_construction(self, spec_graph: TradeGraph) -> None:
        problem = build_route_qubo(spec_graph, "IN", "US")

        assert np.allclose(np.tril(problem.matrix, -1), 0.0)
