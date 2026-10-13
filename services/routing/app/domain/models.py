"""Core domain types for the trade-route graph (spec §3.4, §6 `trade_nodes` / `trade_lanes`).

Money convention
----------------
All monetary values are per-unit floats in a single settlement currency (default USD).
Float is used because this module feeds optimisation and Monte Carlo routines; outputs are
rounded to cents at the API boundary. Do not use these values as a ledger of record.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import StrEnum
from typing import Literal

FacilityType = Literal["origin_supplier", "ftz_hub", "processing_plant", "destination"]

#: Duty base convention. FOB charges duty on the goods value alone; CIF adds the inbound
#: freight (and insurance, when supplied) of the leg being cleared.
ValuationBasis = Literal["fob", "cif"]


class ComplianceFlag(StrEnum):
    """Machine-readable reasons a route is constrained, penalised or rejected."""

    #: A preferential tariff is claimed on a leg whose origin node performed no substantial
    #: transformation. Mere transshipment does not confer origin; claiming it can constitute
    #: customs fraud. Surfaced for human review, never auto-cleared.
    UNSUBSTANTIATED_ORIGIN_CLAIM = "unsubstantiated_origin_claim"
    #: Route does not satisfy a required domestic-content / Buy America (BABA) attribute.
    DOMESTIC_CONTENT_NOT_MET = "domestic_content_not_met"
    #: Route passes through a node the caller excluded (sanctions, de-risking, internal policy).
    EXCLUDED_NODE = "excluded_node"
    #: Route exceeds the caller's maximum transit duration (T_max, spec §3.4).
    LEAD_TIME_EXCEEDED = "lead_time_exceeded"
    #: Route exceeds the caller's maximum hop count.
    HOP_LIMIT_EXCEEDED = "hop_limit_exceeded"
    #: Duty was deferred at an FTZ because the goods were re-exported rather than entered
    #: for consumption. Informational: it changes the cash profile, not the legality.
    FTZ_DUTY_DEFERRED = "ftz_duty_deferred"


@dataclass(frozen=True, slots=True)
class TradeNode:
    """A row of `trade_nodes`."""

    id: str
    node_name: str
    country_code: str
    facility_type: FacilityType | None = None
    compliance_attributes: tuple[str, ...] = ()

    @property
    def is_ftz(self) -> bool:
        return self.facility_type == "ftz_hub"

    def has_attribute(self, attribute: str) -> bool:
        return attribute in self.compliance_attributes


@dataclass(frozen=True, slots=True)
class TradeLane:
    """A row of `trade_lanes`: one directed shipping option between two nodes.

    Parallel lanes between the same pair (sea vs. air vs. rail) are distinct rows and are
    preserved throughout; the schema deliberately does not make (origin, destination) unique.
    """

    id: str
    origin_node_id: str
    destination_node_id: str
    freight_cost_per_unit: float
    transit_days: int
    tariff_rate: float
    processing_cost_per_unit: float = 0.0
    #: True when processing at the destination causes an HS-code shift, i.e. substantial
    #: transformation, which is what confers a new country of origin for downstream legs.
    hs_code_transformation: bool = False
    #: Optional free-text mode label ("sea", "air", ...) used only for reporting.
    mode: str | None = None

    def __post_init__(self) -> None:
        if self.freight_cost_per_unit < 0:
            raise ValueError(f"lane {self.id}: freight_cost_per_unit must be >= 0")
        if self.processing_cost_per_unit < 0:
            raise ValueError(f"lane {self.id}: processing_cost_per_unit must be >= 0")
        if self.transit_days < 0:
            raise ValueError(f"lane {self.id}: transit_days must be >= 0")
        if self.tariff_rate < 0:
            raise ValueError(f"lane {self.id}: tariff_rate must be >= 0")


@dataclass(frozen=True, slots=True)
class RouteConstraints:
    """Caller-supplied feasibility limits (spec §3.4 T_max, §3.5 BABA penalties)."""

    #: T_max — maximum total transit duration in days.
    max_transit_days: int | None = None
    #: Maximum number of legs.
    max_hops: int | None = None
    #: Node ids the route must not traverse (sanctions, de-risking, internal policy).
    excluded_node_ids: frozenset[str] = frozenset()
    #: Compliance attributes every intermediate/destination node must carry.
    required_node_attributes: frozenset[str] = frozenset()
    #: When True, a route claiming a preferential rate without substantial transformation is
    #: rejected outright rather than returned with a warning.
    reject_unsubstantiated_origin: bool = False


@dataclass(frozen=True, slots=True)
class CostBasis:
    """The commercial terms the landed-cost model is evaluated under."""

    #: V0 — customs value per unit of the goods as they leave the origin.
    declared_value_origin: float
    units: float = 1.0
    valuation_basis: ValuationBasis = "fob"
    #: Insurance per unit per leg, added to the CIF duty base. Ignored under FOB.
    insurance_per_unit: float = 0.0
    #: Tariff rate treated as "preferential" for the purpose of origin-claim scrutiny. A leg
    #: charging at or below this rate out of a node that performed no transformation is flagged.
    preferential_tariff_ceiling: float = 0.05

    def __post_init__(self) -> None:
        if self.declared_value_origin < 0:
            raise ValueError("declared_value_origin must be >= 0")
        if self.units <= 0:
            raise ValueError("units must be > 0")


@dataclass(frozen=True, slots=True)
class LegCost:
    """Exact per-unit cost breakdown of a single traversed lane."""

    lane_id: str
    from_node_id: str
    from_node_name: str
    to_node_id: str
    to_node_name: str
    mode: str | None
    freight: float
    processing: float
    duty: float
    duty_base: float
    tariff_rate: float
    transit_days: int
    #: Customs value of the goods entering this leg, before the leg's processing is added.
    goods_value_in: float
    #: Customs value after this leg's processing — the duty base for the next leg.
    goods_value_out: float
    duty_deferred: bool
    hs_code_transformation: bool

    @property
    def total(self) -> float:
        return self.freight + self.processing + self.duty


@dataclass(frozen=True, slots=True)
class Route:
    """A fully priced origin→destination route."""

    node_ids: tuple[str, ...]
    node_names: tuple[str, ...]
    lane_ids: tuple[str, ...]
    legs: tuple[LegCost, ...]
    #: Per-unit total: goods value + freight + processing + duties.
    landed_cost_per_unit: float
    total_transit_days: int
    total_freight: float
    total_processing: float
    total_duty: float
    #: Effective duty as a fraction of the origin declared value — comparable across routes.
    effective_tariff_rate: float
    compliance_flags: tuple[ComplianceFlag, ...] = ()
    #: Human-readable detail for each flag, in the same order.
    compliance_notes: tuple[str, ...] = ()

    @property
    def hop_count(self) -> int:
        return len(self.legs)

    @property
    def is_direct(self) -> bool:
        return self.hop_count == 1

    @property
    def requires_review(self) -> bool:
        """True when a flag needs a human decision before the route may be used."""
        return ComplianceFlag.UNSUBSTANTIATED_ORIGIN_CLAIM in self.compliance_flags

    def total_landed_cost(self, units: float) -> float:
        return self.landed_cost_per_unit * units


@dataclass(slots=True)
class RouteSearchResult:
    """Outcome of a K-shortest-path search."""

    routes: list[Route] = field(default_factory=list)
    #: "proven" when every unexplored path was bounded out and the returned set is provably the
    #: true top-K; "budget_exhausted" when enumeration hit its cap and the set is best-effort.
    optimality: Literal["proven", "budget_exhausted"] = "proven"
    node_sequences_examined: int = 0
    lane_combinations_scored: int = 0
    #: Routes discarded by constraints, keyed by the flag that rejected them.
    rejected: dict[str, int] = field(default_factory=dict)

    @property
    def baseline(self) -> Route | None:
        """The cheapest direct (single-leg) route, i.e. the no-arbitrage baseline."""
        return next((r for r in self.routes if r.is_direct), None)

    @property
    def best(self) -> Route | None:
        return self.routes[0] if self.routes else None
