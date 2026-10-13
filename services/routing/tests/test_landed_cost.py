"""Landed-cost model: value accumulation, FTZ deferral and the origin-claim screen."""

from __future__ import annotations

import pytest

from app.domain.graph import TradeGraph
from app.domain.landed_cost import (
    RouteTopologyError,
    check_constraints,
    lower_bound_weight,
    price_route,
)
from app.domain.models import ComplianceFlag, CostBasis, RouteConstraints, TradeLane, TradeNode


def _nodes(*nodes: TradeNode) -> dict[str, TradeNode]:
    return {node.id: node for node in nodes}


class TestDirectRoute:
    def test_matches_the_spec_edge_weight_formula(self, basis: CostBasis) -> None:
        # W = freight + processing + declared_value * tariff = 8 + 0 + 100*0.25 = 33, on top of the goods.
        nodes = _nodes(TradeNode("IN", "Mumbai", "IND"), TradeNode("US", "Houston", "USA", "destination"))
        lane = TradeLane("L", "IN", "US", 8.0, 32, 0.25)

        route = price_route([lane], nodes, basis)

        assert route.total_duty == pytest.approx(25.0)
        assert route.landed_cost_per_unit == pytest.approx(133.0)
        assert route.effective_tariff_rate == pytest.approx(0.25)
        assert route.is_direct

    def test_cif_basis_charges_duty_on_freight_too(self, basis: CostBasis) -> None:
        nodes = _nodes(TradeNode("IN", "Mumbai", "IND"), TradeNode("US", "Houston", "USA", "destination"))
        lane = TradeLane("L", "IN", "US", 8.0, 32, 0.25)
        cif = CostBasis(declared_value_origin=100.0, valuation_basis="cif", insurance_per_unit=2.0)

        route = price_route([lane], nodes, cif)

        assert route.legs[0].duty_base == pytest.approx(110.0)
        assert route.total_duty == pytest.approx(27.5)


class TestValueAccumulation:
    """The correction to the spec's constant-``base_value`` reference implementation."""

    def test_duty_base_grows_by_processing_performed_upstream(self, basis: CostBasis) -> None:
        nodes = _nodes(
            TradeNode("A", "Origin", "IND"),
            TradeNode("B", "Processor", "MEX", "processing_plant"),
            TradeNode("C", "Market", "USA", "destination"),
        )
        lanes = [
            TradeLane("L1", "A", "B", 5.0, 10, 0.0, processing_cost_per_unit=20.0),
            TradeLane("L2", "B", "C", 5.0, 5, 0.10),
        ]

        route = price_route(lanes, nodes, basis)

        # Second leg clears at 120 (100 + 20 of value added), not at the original 100.
        assert route.legs[1].duty_base == pytest.approx(120.0)
        assert route.legs[1].duty == pytest.approx(12.0)
        # A flat-base model would have charged 10.0 and understated the route by 2.0.
        assert route.landed_cost_per_unit == pytest.approx(100 + 5 + 20 + 5 + 12)

    def test_goods_value_chains_across_every_leg(self, basis: CostBasis) -> None:
        nodes = _nodes(
            TradeNode("A", "A", "IND"),
            TradeNode("B", "B", "VNM", "processing_plant"),
            TradeNode("C", "C", "MEX", "processing_plant"),
            TradeNode("D", "D", "USA", "destination"),
        )
        lanes = [
            TradeLane("L1", "A", "B", 1.0, 5, 0.0, processing_cost_per_unit=10.0),
            TradeLane("L2", "B", "C", 1.0, 5, 0.0, processing_cost_per_unit=15.0),
            TradeLane("L3", "C", "D", 1.0, 5, 0.20),
        ]

        route = price_route(lanes, nodes, basis)

        assert [leg.goods_value_in for leg in route.legs] == pytest.approx([100.0, 110.0, 125.0])
        assert route.legs[2].duty == pytest.approx(25.0)


class TestFtzDeferral:
    def test_duty_is_waived_on_re_export_but_charged_at_the_destination(self, basis: CostBasis) -> None:
        nodes = _nodes(
            TradeNode("IN", "Mumbai", "IND"),
            TradeNode("AE", "Jebel Ali FTZ", "ARE", "ftz_hub"),
            TradeNode("US", "Houston", "USA", "destination"),
        )
        lanes = [
            TradeLane("L1", "IN", "AE", 3.0, 9, 0.05),
            TradeLane("L2", "AE", "US", 9.0, 24, 0.035),
        ]

        route = price_route(lanes, nodes, basis)

        assert route.legs[0].duty_deferred is True
        assert route.legs[0].duty == pytest.approx(0.0)
        assert route.legs[1].duty_deferred is False
        assert route.legs[1].duty == pytest.approx(3.5)
        assert ComplianceFlag.FTZ_DUTY_DEFERRED in route.compliance_flags

    def test_an_ftz_that_is_the_final_destination_still_pays_duty(self, basis: CostBasis) -> None:
        nodes = _nodes(TradeNode("IN", "Mumbai", "IND"), TradeNode("AE", "Jebel Ali FTZ", "ARE", "ftz_hub"))
        route = price_route([TradeLane("L1", "IN", "AE", 3.0, 9, 0.05)], nodes, basis)

        assert route.legs[0].duty_deferred is False
        assert route.legs[0].duty == pytest.approx(5.0)


class TestOriginClaimScreen:
    def test_preferential_rate_after_transformation_is_not_flagged(self, basis: CostBasis) -> None:
        nodes = _nodes(
            TradeNode("IN", "Mumbai", "IND"),
            TradeNode("MX", "Monterrey", "MEX", "processing_plant"),
            TradeNode("US", "Houston", "USA", "destination"),
        )
        lanes = [
            TradeLane("L1", "IN", "MX", 7.0, 28, 0.0, processing_cost_per_unit=6.0, hs_code_transformation=True),
            TradeLane("L2", "MX", "US", 2.0, 3, 0.0),
        ]

        route = price_route(lanes, nodes, basis)

        assert ComplianceFlag.UNSUBSTANTIATED_ORIGIN_CLAIM not in route.compliance_flags
        assert route.requires_review is False

    def test_preferential_rate_without_transformation_is_flagged(self, basis: CostBasis) -> None:
        nodes = _nodes(
            TradeNode("IN", "Mumbai", "IND"),
            TradeNode("MX", "Monterrey", "MEX", "processing_plant"),
            TradeNode("US", "Houston", "USA", "destination"),
        )
        lanes = [
            TradeLane("L1", "IN", "MX", 7.0, 28, 0.0, hs_code_transformation=False),
            TradeLane("L2", "MX", "US", 2.0, 3, 0.0),
        ]

        route = price_route(lanes, nodes, basis)

        assert ComplianceFlag.UNSUBSTANTIATED_ORIGIN_CLAIM in route.compliance_flags
        assert route.requires_review is True
        assert "substantial transformation" in " ".join(route.compliance_notes)

    def test_the_first_leg_is_never_flagged(self, basis: CostBasis) -> None:
        """Goods leaving their actual supplier have genuine origin, whatever the rate."""
        nodes = _nodes(TradeNode("IN", "Mumbai", "IND"), TradeNode("US", "Houston", "USA", "destination"))
        route = price_route([TradeLane("L", "IN", "US", 8.0, 32, 0.0)], nodes, basis)

        assert route.requires_review is False

    def test_a_high_downstream_rate_is_not_a_preference_claim(self, basis: CostBasis) -> None:
        nodes = _nodes(
            TradeNode("IN", "Mumbai", "IND"),
            TradeNode("MX", "Monterrey", "MEX"),
            TradeNode("US", "Houston", "USA", "destination"),
        )
        lanes = [TradeLane("L1", "IN", "MX", 7.0, 28, 0.0), TradeLane("L2", "MX", "US", 2.0, 3, 0.25)]

        route = price_route(lanes, nodes, basis)

        assert ComplianceFlag.UNSUBSTANTIATED_ORIGIN_CLAIM not in route.compliance_flags

    def test_the_ceiling_is_configurable_for_mfn_duty_free_goods(self) -> None:
        nodes = _nodes(
            TradeNode("IN", "Mumbai", "IND"),
            TradeNode("MX", "Monterrey", "MEX"),
            TradeNode("US", "Houston", "USA", "destination"),
        )
        lanes = [TradeLane("L1", "IN", "MX", 7.0, 28, 0.0), TradeLane("L2", "MX", "US", 2.0, 3, 0.0)]
        permissive = CostBasis(declared_value_origin=100.0, preferential_tariff_ceiling=-1.0)

        route = price_route(lanes, nodes, permissive)

        assert route.requires_review is False


class TestLowerBound:
    def test_never_exceeds_the_realised_cost_of_a_leg(self, spec_graph: TradeGraph) -> None:
        """Admissibility — the property the search's optimality proof rests on."""
        for lane in spec_graph.lanes.values():
            bound = lower_bound_weight(lane, spec_graph.nodes[lane.destination_node_id], spec_graph.basis)
            # The costliest realisation of a leg: maximum value accumulated, duty actually charged.
            worst = lane.freight_cost_per_unit + lane.processing_cost_per_unit + 500.0 * lane.tariff_rate
            assert bound <= worst + 1e-9

    def test_assumes_deferral_at_an_ftz(self, basis: CostBasis) -> None:
        ftz = TradeNode("AE", "Jebel Ali", "ARE", "ftz_hub")
        plain = TradeNode("XX", "Plain", "ARE", "processing_plant")
        lane = TradeLane("L", "IN", "AE", 3.0, 9, 0.05)

        assert lower_bound_weight(lane, ftz, basis) == pytest.approx(3.0)
        assert lower_bound_weight(lane, plain, basis) == pytest.approx(8.0)


class TestTopologyValidation:
    def test_rejects_disconnected_lanes(self, basis: CostBasis) -> None:
        nodes = _nodes(
            TradeNode("A", "A", "IND"), TradeNode("B", "B", "MEX"), TradeNode("C", "C", "USA")
        )
        lanes = [TradeLane("L1", "A", "B", 1.0, 1, 0.0), TradeLane("L2", "A", "C", 1.0, 1, 0.0)]

        with pytest.raises(RouteTopologyError, match="preceding lane ends at"):
            price_route(lanes, nodes, basis)

    def test_rejects_an_empty_route(self, basis: CostBasis) -> None:
        with pytest.raises(RouteTopologyError):
            price_route([], {}, basis)

    def test_rejects_unknown_nodes(self, basis: CostBasis) -> None:
        with pytest.raises(RouteTopologyError, match="unknown node ids"):
            price_route([TradeLane("L", "A", "B", 1.0, 1, 0.0)], _nodes(TradeNode("A", "A", "IND")), basis)

    @pytest.mark.parametrize(
        "field,value",
        [("freight_cost_per_unit", -1.0), ("transit_days", -1), ("tariff_rate", -0.1), ("processing_cost_per_unit", -1.0)],
    )
    def test_lane_rejects_negative_inputs(self, field: str, value: float) -> None:
        kwargs = {
            "id": "L", "origin_node_id": "A", "destination_node_id": "B",
            "freight_cost_per_unit": 1.0, "transit_days": 1, "tariff_rate": 0.0,
        }
        kwargs[field] = value
        with pytest.raises(ValueError, match=field):
            TradeLane(**kwargs)  # type: ignore[arg-type]


class TestConstraints:
    def test_flags_each_violation_type(self, spec_graph: TradeGraph) -> None:
        lanes = [spec_graph.lanes["L-in-ae"], spec_graph.lanes["L-ae-us"]]
        route = price_route(lanes, spec_graph.node_map, spec_graph.basis)  # 33 days, 2 hops, via AE

        assert ComplianceFlag.LEAD_TIME_EXCEEDED in check_constraints(
            route, spec_graph.node_map, RouteConstraints(max_transit_days=20)
        )
        assert ComplianceFlag.HOP_LIMIT_EXCEEDED in check_constraints(
            route, spec_graph.node_map, RouteConstraints(max_hops=1)
        )
        assert ComplianceFlag.EXCLUDED_NODE in check_constraints(
            route, spec_graph.node_map, RouteConstraints(excluded_node_ids=frozenset({"AE"}))
        )
        # Jebel Ali carries no BABA attribute, so a BABA requirement rejects the route.
        assert ComplianceFlag.DOMESTIC_CONTENT_NOT_MET in check_constraints(
            route, spec_graph.node_map, RouteConstraints(required_node_attributes=frozenset({"BABA_Compliant"}))
        )
        assert check_constraints(route, spec_graph.node_map, RouteConstraints()) == []

    def test_origin_attributes_are_not_required_of_the_supplier(self, spec_graph: TradeGraph) -> None:
        """The requirement applies to nodes the route chooses, not to the supplier as found."""
        lanes = [spec_graph.lanes["L-in-mx"], spec_graph.lanes["L-mx-us"]]
        route = price_route(lanes, spec_graph.node_map, spec_graph.basis)

        violations = check_constraints(
            route, spec_graph.node_map, RouteConstraints(required_node_attributes=frozenset({"BABA_Compliant"}))
        )

        assert violations == []

    def test_unsubstantiated_origin_can_be_rejected_rather_than_flagged(self, spec_graph: TradeGraph) -> None:
        lanes = [spec_graph.lanes["L-in-ae"], spec_graph.lanes["L-ae-us"]]
        route = price_route(lanes, spec_graph.node_map, spec_graph.basis)

        violations = check_constraints(
            route, spec_graph.node_map, RouteConstraints(reject_unsubstantiated_origin=True)
        )

        assert ComplianceFlag.UNSUBSTANTIATED_ORIGIN_CLAIM in violations
