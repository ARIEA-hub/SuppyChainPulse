"""Indirect-route arbitrage analysis (spec §3.4).

Ties the pieces together into the comparison the spec's diagram describes: a direct baseline
(India -> USA at a punitive tariff) measured against indirect alternatives through intermediate
nodes (Mexico FTZ, UAE FTZ) that reach the destination at a lower total landed cost.

Savings are always quoted against the **direct** lane, because that is the decision being made:
"should this shipment go direct, or through a node?" If no direct lane exists, the cheapest
found route becomes the reference and `ArbitrageAnalysis.baseline_is_direct` is False.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from .graph import TradeGraph
from .models import ComplianceFlag, Route, RouteConstraints, RouteSearchResult
from .traversal import find_bottlenecks
from .yen import cheapest_direct_route, k_shortest_routes


@dataclass(frozen=True, slots=True)
class ArbitrageOption:
    """One candidate route scored against the baseline."""

    route: Route
    savings_per_unit: float
    savings_total: float
    savings_pct: float
    #: Extra days versus the baseline; negative when the indirect route is also faster.
    additional_transit_days: int
    #: Duty avoided per unit versus the baseline.
    duty_saved_per_unit: float

    @property
    def is_baseline(self) -> bool:
        return self.savings_per_unit == 0.0 and self.additional_transit_days == 0


@dataclass(slots=True)
class ArbitrageAnalysis:
    """Full result of an origin->destination arbitrage evaluation."""

    origin_node_id: str
    destination_node_id: str
    units: float
    baseline: Route | None
    baseline_is_direct: bool
    options: list[ArbitrageOption] = field(default_factory=list)
    search: RouteSearchResult | None = None
    #: Nodes every viable corridor depends on — single points of regulatory/physical failure.
    bottleneck_node_ids: tuple[str, ...] = ()
    bottleneck_node_names: tuple[str, ...] = ()
    warnings: tuple[str, ...] = ()

    @property
    def best_option(self) -> ArbitrageOption | None:
        """Cheapest option that carries no flag requiring human review."""
        return next((option for option in self.options if not option.route.requires_review), None)

    @property
    def max_savings_total(self) -> float:
        return max((option.savings_total for option in self.options), default=0.0)


def evaluate_arbitrage(
    graph: TradeGraph,
    origin_node_id: str,
    destination_node_id: str,
    *,
    units: float = 1.0,
    k: int = 3,
    constraints: RouteConstraints | None = None,
    include_bottlenecks: bool = True,
) -> ArbitrageAnalysis:
    """Compare the direct lane against the K cheapest routes.

    Args:
        graph: The trade graph, already carrying the cost basis.
        origin_node_id: Supplier node.
        destination_node_id: Market node.
        units: Quantity, used to scale per-unit savings to a contract total.
        k: Number of routes to return.
        constraints: Lead-time, hop, exclusion and compliance limits.
        include_bottlenecks: Whether to run the (more expensive) bottleneck analysis.
    """
    constraints = constraints or RouteConstraints()
    search = k_shortest_routes(
        graph, origin_node_id, destination_node_id, k=k, constraints=constraints
    )
    direct = cheapest_direct_route(graph, origin_node_id, destination_node_id, constraints)

    baseline = direct or search.best
    baseline_is_direct = direct is not None
    warnings: list[str] = []

    if baseline is None:
        return ArbitrageAnalysis(
            origin_node_id=origin_node_id,
            destination_node_id=destination_node_id,
            units=units,
            baseline=None,
            baseline_is_direct=False,
            search=search,
            warnings=("No route connects the origin to the destination under these constraints.",),
        )

    if not baseline_is_direct:
        warnings.append(
            "No direct lane exists between these nodes; savings are measured against the cheapest "
            "available route rather than against direct procurement."
        )
    if search.optimality == "budget_exhausted":
        warnings.append(
            "Search hit its enumeration budget, so these are the best routes found rather than a "
            "proven top-K. Tighten the constraints or raise the budget for a guarantee."
        )

    options = [
        ArbitrageOption(
            route=route,
            savings_per_unit=(savings := baseline.landed_cost_per_unit - route.landed_cost_per_unit),
            savings_total=savings * units,
            savings_pct=(savings / baseline.landed_cost_per_unit * 100.0)
            if baseline.landed_cost_per_unit
            else 0.0,
            additional_transit_days=route.total_transit_days - baseline.total_transit_days,
            duty_saved_per_unit=baseline.total_duty - route.total_duty,
        )
        for route in search.routes
    ]

    flagged = sum(1 for option in options if option.route.requires_review)
    if flagged:
        warnings.append(
            f"{flagged} of {len(options)} routes claim a preferential tariff without a recorded "
            f"substantial transformation. Verify origin before relying on those rates."
        )
    if ComplianceFlag.LEAD_TIME_EXCEEDED.value in search.rejected:
        warnings.append(
            f"{search.rejected[ComplianceFlag.LEAD_TIME_EXCEEDED.value]} cheaper routes were "
            f"rejected for exceeding the transit limit."
        )

    bottleneck_ids: tuple[str, ...] = ()
    bottleneck_names: tuple[str, ...] = ()
    if include_bottlenecks:
        bottlenecks = find_bottlenecks(graph, origin_node_id, destination_node_id)
        bottleneck_ids = tuple(node.id for node in bottlenecks)
        bottleneck_names = tuple(node.node_name for node in bottlenecks)
        if bottlenecks:
            warnings.append(
                "Every route depends on: "
                + ", ".join(node.node_name for node in bottlenecks)
                + ". A disruption there severs the corridor."
            )

    return ArbitrageAnalysis(
        origin_node_id=origin_node_id,
        destination_node_id=destination_node_id,
        units=units,
        baseline=baseline,
        baseline_is_direct=baseline_is_direct,
        options=options,
        search=search,
        bottleneck_node_ids=bottleneck_ids,
        bottleneck_node_names=bottleneck_names,
        warnings=tuple(warnings),
    )
