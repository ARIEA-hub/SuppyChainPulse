"""Exact, path-dependent landed-cost model (spec §3.4).

The spec states the edge weight as::

    W(u,v) = Freight(u,v) + Processing Cost(v) + Declared Value x Tariff(u->v)

and the reference implementation evaluates it with a constant ``base_value`` per lane. That is
only correct for a single-hop route. Customs value *accumulates*: processing performed at an
intermediate node is value added, so the duty base on the next leg is larger than the value that
left the origin. Because of that the cost of a route is **not** the sum of independent edge
weights, which is precisely why indirect routing can beat a direct lane — and why it must be
priced by walking the route rather than by summing static weights.

``price_route`` walks a route and applies, per leg:

1. duty base  -- goods value on arrival (plus this leg's freight/insurance under CIF terms);
2. duty       -- base x the leg's tariff rate, waived when the goods are re-exported from an FTZ
                 rather than entered for consumption;
3. value add  -- the destination's processing cost, which becomes the next leg's duty base.

``lower_bound_weight`` gives an admissible (never-overestimating) per-edge cost used to enumerate
candidate routes; see ``yen.py`` for how the two combine into a provable top-K.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence

from .models import (
    ComplianceFlag,
    CostBasis,
    LegCost,
    Route,
    RouteConstraints,
    TradeLane,
    TradeNode,
)


class RouteTopologyError(ValueError):
    """The supplied lane sequence is not a connected path."""


def lower_bound_weight(lane: TradeLane, destination: TradeNode, basis: CostBasis) -> float:
    """A cost for `lane` that can never exceed its true cost on any route.

    Two effects are bounded away:

    * **Value accumulation.** The real duty base is ``V0 + (processing already performed)``,
      which is ``>= V0``. Using ``V0`` therefore under-charges duty, never over-charges.
    * **FTZ deferral.** Duty into an FTZ hub is waived when the goods are re-exported. Whether
      that applies depends on the node's position in the route, so the bound assumes the
      cheaper case (waived) for every FTZ hub.

    Admissibility is what makes the search in `yen.py` provably optimal, so any change here must
    preserve ``lower_bound_weight(lane) <= actual cost of lane on every route``.
    """
    duty_base = basis.declared_value_origin
    if basis.valuation_basis == "cif":
        duty_base += lane.freight_cost_per_unit + basis.insurance_per_unit
    duty = 0.0 if destination.is_ftz else duty_base * lane.tariff_rate
    return lane.freight_cost_per_unit + lane.processing_cost_per_unit + duty


def price_route(
    lanes: Sequence[TradeLane],
    nodes: Mapping[str, TradeNode],
    basis: CostBasis,
) -> Route:
    """Price a concrete sequence of lanes. Raises `RouteTopologyError` if they do not connect."""
    if not lanes:
        raise RouteTopologyError("a route must contain at least one lane")

    for previous, current in zip(lanes, lanes[1:]):
        if previous.destination_node_id != current.origin_node_id:
            raise RouteTopologyError(
                f"lane {current.id} starts at {current.origin_node_id}, "
                f"but the preceding lane ends at {previous.destination_node_id}"
            )

    missing = {n for lane in lanes for n in (lane.origin_node_id, lane.destination_node_id)} - nodes.keys()
    if missing:
        raise RouteTopologyError(f"unknown node ids referenced by lanes: {sorted(missing)}")

    goods_value = basis.declared_value_origin
    legs: list[LegCost] = []
    flags: list[ComplianceFlag] = []
    notes: list[str] = []
    last_leg_index = len(lanes) - 1

    for index, lane in enumerate(lanes):
        origin = nodes[lane.origin_node_id]
        destination = nodes[lane.destination_node_id]

        duty_base = goods_value
        if basis.valuation_basis == "cif":
            duty_base += lane.freight_cost_per_unit + basis.insurance_per_unit

        # Goods moved into an FTZ and re-exported are not entered for consumption, so the duty is
        # not collected. On the final leg the goods do enter the market, so duty always applies.
        deferred = destination.is_ftz and index != last_leg_index
        duty = 0.0 if deferred else duty_base * lane.tariff_rate
        if deferred and lane.tariff_rate > 0:
            flags.append(ComplianceFlag.FTZ_DUTY_DEFERRED)
            notes.append(
                f"Duty of {duty_base * lane.tariff_rate:,.2f}/unit deferred at {destination.node_name} "
                f"(FTZ re-export). Deferral is conditional on the goods actually leaving the zone."
            )

        # Origin-claim screen: a preferential rate out of an intermediate node is only earned if
        # the goods were substantially transformed there. The transformation, when it happens, is
        # recorded on the inbound lane. The first leg leaves the genuine supplier, so it is exempt.
        if (
            index > 0
            and lane.tariff_rate <= basis.preferential_tariff_ceiling
            and not lanes[index - 1].hs_code_transformation
        ):
            flags.append(ComplianceFlag.UNSUBSTANTIATED_ORIGIN_CLAIM)
            notes.append(
                f"Leg {origin.node_name} -> {destination.node_name} claims a preferential rate of "
                f"{lane.tariff_rate:.2%}, but no HS-code shift is recorded at {origin.node_name}. "
                f"Transshipment alone does not confer origin. Verify origin under the rules that "
                f"govern this rate: the trade agreement's rules of origin for a preferential rate "
                f"(e.g. USMCA tariff-shift/RVC rules), or substantial transformation for "
                f"non-preferential duties; the two can differ for the same good. Confirm "
                f"before relying on this rate."
            )

        goods_value_out = goods_value + lane.processing_cost_per_unit
        legs.append(
            LegCost(
                lane_id=lane.id,
                from_node_id=origin.id,
                from_node_name=origin.node_name,
                to_node_id=destination.id,
                to_node_name=destination.node_name,
                mode=lane.mode,
                freight=lane.freight_cost_per_unit,
                processing=lane.processing_cost_per_unit,
                duty=duty,
                duty_base=duty_base,
                tariff_rate=lane.tariff_rate,
                transit_days=lane.transit_days,
                goods_value_in=goods_value,
                goods_value_out=goods_value_out,
                duty_deferred=deferred,
                hs_code_transformation=lane.hs_code_transformation,
            )
        )
        goods_value = goods_value_out

    total_freight = sum(leg.freight for leg in legs)
    total_processing = sum(leg.processing for leg in legs)
    total_duty = sum(leg.duty for leg in legs)
    node_ids = (legs[0].from_node_id, *(leg.to_node_id for leg in legs))
    node_names = (legs[0].from_node_name, *(leg.to_node_name for leg in legs))

    return Route(
        node_ids=node_ids,
        node_names=node_names,
        lane_ids=tuple(lane.id for lane in lanes),
        legs=tuple(legs),
        landed_cost_per_unit=basis.declared_value_origin + total_freight + total_processing + total_duty,
        total_transit_days=sum(leg.transit_days for leg in legs),
        total_freight=total_freight,
        total_processing=total_processing,
        total_duty=total_duty,
        effective_tariff_rate=(total_duty / basis.declared_value_origin) if basis.declared_value_origin else 0.0,
        compliance_flags=tuple(flags),
        compliance_notes=tuple(notes),
    )


def check_constraints(
    route: Route,
    nodes: Mapping[str, TradeNode],
    constraints: RouteConstraints,
) -> list[ComplianceFlag]:
    """Return the constraint violations that make `route` infeasible (empty when it passes).

    `ComplianceFlag.FTZ_DUTY_DEFERRED` is informational and never appears here.
    """
    violations: list[ComplianceFlag] = []

    if constraints.max_transit_days is not None and route.total_transit_days > constraints.max_transit_days:
        violations.append(ComplianceFlag.LEAD_TIME_EXCEEDED)
    if constraints.max_hops is not None and route.hop_count > constraints.max_hops:
        violations.append(ComplianceFlag.HOP_LIMIT_EXCEEDED)
    if constraints.excluded_node_ids.intersection(route.node_ids):
        violations.append(ComplianceFlag.EXCLUDED_NODE)

    if constraints.required_node_attributes:
        # The origin is the supplier as found; the requirement applies to every node the route
        # chooses to route through, including the destination.
        for node_id in route.node_ids[1:]:
            attributes = nodes[node_id].compliance_attributes
            if not constraints.required_node_attributes.issubset(attributes):
                violations.append(ComplianceFlag.DOMESTIC_CONTENT_NOT_MET)
                break

    if constraints.reject_unsubstantiated_origin and route.requires_review:
        violations.append(ComplianceFlag.UNSUBSTANTIATED_ORIGIN_CLAIM)

    return violations
