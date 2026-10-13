"""Request and response models for the routing API.

Field descriptions here become the OpenAPI 3.0 documentation the Software Integrator persona
(spec §2.3) consumes, so every externally visible field carries one.
"""

from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .domain.models import (
    CostBasis,
    Route,
    RouteConstraints,
    TradeLane,
    TradeNode,
)
from .finance.barrier import BarrierType
from .finance.black_scholes import OptionType

# --------------------------------------------------------------------------------------------
# Inbound graph description
# --------------------------------------------------------------------------------------------


class TradeNodePayload(BaseModel):
    """A facility in the trade network."""

    id: str
    node_name: str
    country_code: str = Field(description="ISO 3166 alpha-3 country code.")
    facility_type: Literal["origin_supplier", "ftz_hub", "processing_plant", "destination"] | None = None
    compliance_attributes: list[str] = Field(
        default_factory=list,
        description="Programme eligibility, e.g. ['USMCA_Eligible', 'BABA_Compliant'].",
    )

    def to_domain(self) -> TradeNode:
        return TradeNode(
            id=self.id,
            node_name=self.node_name,
            country_code=self.country_code,
            facility_type=self.facility_type,
            compliance_attributes=tuple(self.compliance_attributes),
        )


class TradeLanePayload(BaseModel):
    """A directed shipping option. Parallel lanes between the same pair are separate entries."""

    id: str
    origin_node_id: str
    destination_node_id: str
    freight_cost_per_unit: float = Field(ge=0)
    transit_days: int = Field(ge=0)
    tariff_rate: float = Field(ge=0, description="Decimal fraction; 0.25 means 25%.")
    processing_cost_per_unit: float = Field(default=0.0, ge=0)
    hs_code_transformation: bool = Field(
        default=False,
        description=(
            "True when processing at the destination causes an HS-code shift, i.e. substantial "
            "transformation. This is what confers a new country of origin for downstream legs; "
            "without it, a preferential rate claimed further along the route is flagged for review."
        ),
    )
    mode: str | None = Field(default=None, description="Optional label such as 'sea' or 'air'.")

    def to_domain(self) -> TradeLane:
        return TradeLane(
            id=self.id,
            origin_node_id=self.origin_node_id,
            destination_node_id=self.destination_node_id,
            freight_cost_per_unit=self.freight_cost_per_unit,
            transit_days=self.transit_days,
            tariff_rate=self.tariff_rate,
            processing_cost_per_unit=self.processing_cost_per_unit,
            hs_code_transformation=self.hs_code_transformation,
            mode=self.mode,
        )


class GraphPayload(BaseModel):
    """An inline trade network, used instead of loading one from the database."""

    nodes: list[TradeNodePayload] = Field(min_length=1)
    lanes: list[TradeLanePayload] = Field(min_length=1)


class CostBasisPayload(BaseModel):
    """Commercial terms the landed cost is evaluated under."""

    declared_value_origin: float = Field(gt=0, description="Customs value per unit leaving the origin.")
    units: float = Field(default=1.0, gt=0)
    valuation_basis: Literal["fob", "cif"] = Field(
        default="fob",
        description="FOB charges duty on goods value alone; CIF adds the leg's freight and insurance.",
    )
    insurance_per_unit: float = Field(default=0.0, ge=0)
    preferential_tariff_ceiling: float = Field(
        default=0.05,
        ge=0,
        description=(
            "Rates at or below this are treated as preferential for the origin-claim screen. "
            "Raise it for goods that are duty-free on an MFN basis to avoid false positives."
        ),
    )

    def to_domain(self) -> CostBasis:
        return CostBasis(
            declared_value_origin=self.declared_value_origin,
            units=self.units,
            valuation_basis=self.valuation_basis,
            insurance_per_unit=self.insurance_per_unit,
            preferential_tariff_ceiling=self.preferential_tariff_ceiling,
        )


class ConstraintsPayload(BaseModel):
    """Feasibility limits applied during the search."""

    max_transit_days: int | None = Field(default=None, ge=0, description="T_max from spec §3.4.")
    max_hops: int | None = Field(default=None, ge=1)
    excluded_node_ids: list[str] = Field(default_factory=list)
    required_node_attributes: list[str] = Field(
        default_factory=list,
        description="Attributes every node after the origin must carry, e.g. ['BABA_Compliant'].",
    )
    reject_unsubstantiated_origin: bool = Field(
        default=False,
        description="Reject routes claiming a preferential rate without transformation, instead of flagging them.",
    )

    def to_domain(self) -> RouteConstraints:
        return RouteConstraints(
            max_transit_days=self.max_transit_days,
            max_hops=self.max_hops,
            excluded_node_ids=frozenset(self.excluded_node_ids),
            required_node_attributes=frozenset(self.required_node_attributes),
            reject_unsubstantiated_origin=self.reject_unsubstantiated_origin,
        )


class NetworkSource(BaseModel):
    """Where the graph comes from: inline, or loaded from Postgres."""

    graph: GraphPayload | None = Field(
        default=None, description="Inline network. When omitted, the network is read from the database."
    )
    country_codes: list[str] | None = Field(
        default=None, description="When loading from the database, restrict to these countries."
    )


# --------------------------------------------------------------------------------------------
# Route search
# --------------------------------------------------------------------------------------------


class ArbitrageRequest(NetworkSource):
    """Compare direct procurement against indirect multi-hop routes."""

    origin_node_id: str
    destination_node_id: str
    basis: CostBasisPayload
    units: Annotated[float, Field(gt=0)] = 1.0
    k: Annotated[int, Field(ge=1, le=25)] = 3
    constraints: ConstraintsPayload = Field(default_factory=ConstraintsPayload)
    include_bottlenecks: bool = True

    @model_validator(mode="after")
    def _distinct_endpoints(self) -> ArbitrageRequest:
        if self.origin_node_id == self.destination_node_id:
            raise ValueError("origin_node_id and destination_node_id must differ")
        return self


class LegResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    lane_id: str
    from_node_name: str
    to_node_name: str
    mode: str | None
    freight: float
    processing: float
    duty: float
    duty_base: float = Field(description="Customs value the duty was assessed on for this leg.")
    tariff_rate: float
    transit_days: int
    duty_deferred: bool = Field(description="True when duty was waived under FTZ re-export.")
    hs_code_transformation: bool


class RouteResponse(BaseModel):
    node_ids: list[str]
    node_names: list[str]
    lane_ids: list[str]
    legs: list[LegResponse]
    landed_cost_per_unit: float
    total_landed_cost: float
    total_transit_days: int
    total_freight: float
    total_processing: float
    total_duty: float
    effective_tariff_rate: float
    hop_count: int
    is_direct: bool
    requires_review: bool = Field(
        description="True when a compliance flag needs a human decision before using this route."
    )
    compliance_flags: list[str]
    compliance_notes: list[str]

    @classmethod
    def from_domain(cls, route: Route, units: float) -> RouteResponse:
        return cls(
            node_ids=list(route.node_ids),
            node_names=list(route.node_names),
            lane_ids=list(route.lane_ids),
            legs=[LegResponse.model_validate(leg) for leg in route.legs],
            landed_cost_per_unit=route.landed_cost_per_unit,
            total_landed_cost=route.total_landed_cost(units),
            total_transit_days=route.total_transit_days,
            total_freight=route.total_freight,
            total_processing=route.total_processing,
            total_duty=route.total_duty,
            effective_tariff_rate=route.effective_tariff_rate,
            hop_count=route.hop_count,
            is_direct=route.is_direct,
            requires_review=route.requires_review,
            compliance_flags=[flag.value for flag in route.compliance_flags],
            compliance_notes=list(route.compliance_notes),
        )


class ArbitrageOptionResponse(BaseModel):
    route: RouteResponse
    savings_per_unit: float
    savings_total: float
    savings_pct: float
    additional_transit_days: int
    duty_saved_per_unit: float


class SearchMetadata(BaseModel):
    optimality: Literal["proven", "budget_exhausted"] = Field(
        description=(
            "'proven' means every unexplored route was bounded out and this is the true top-K. "
            "'budget_exhausted' means enumeration hit its cap and the result is best-effort."
        )
    )
    node_sequences_examined: int
    lane_combinations_scored: int
    rejected: dict[str, int] = Field(description="Counts of routes discarded, keyed by constraint.")


class ArbitrageResponse(BaseModel):
    origin_node_id: str
    destination_node_id: str
    units: float
    baseline: RouteResponse | None
    baseline_is_direct: bool
    options: list[ArbitrageOptionResponse]
    best_option_index: int | None = Field(
        default=None, description="Index into `options` of the cheapest route needing no review."
    )
    max_savings_total: float
    bottleneck_node_ids: list[str]
    bottleneck_node_names: list[str]
    search: SearchMetadata | None
    warnings: list[str]


# --------------------------------------------------------------------------------------------
# Hedging
# --------------------------------------------------------------------------------------------


class FxHedgePayload(BaseModel):
    """An FX option hedge on the foreign-currency portion of the procurement."""

    pair: str = Field(description="Label such as 'INR/USD'.")
    notional_foreign: float = Field(ge=0, description="Units of foreign currency to be settled.")
    spot: float = Field(gt=0, description="Domestic currency per unit of foreign currency.")
    strike: float = Field(gt=0)
    volatility: float = Field(ge=0, description="Annualised, e.g. 0.12 for 12%.")
    domestic_rate: float
    foreign_rate: float
    option_type: OptionType = Field(
        default=OptionType.CALL, description="CALL protects a buyer of foreign currency."
    )
    barrier_type: BarrierType | None = Field(
        default=None, description="Set for a knock-in/knock-out structure; omit for a vanilla."
    )
    barrier: float | None = Field(default=None, gt=0)
    rebate: float = Field(default=0.0, ge=0)

    @model_validator(mode="after")
    def _barrier_pair(self) -> FxHedgePayload:
        if (self.barrier_type is None) != (self.barrier is None):
            raise ValueError("barrier_type and barrier must be supplied together")
        return self


class CommodityHedgePayload(BaseModel):
    """A commodity input exposure and the futures contract used to hedge it."""

    commodity: str = Field(description="Label such as 'copper'.")
    quantity: float = Field(ge=0, description="Units of the commodity consumed.")
    spot_price: float = Field(gt=0)
    volatility: float = Field(ge=0)
    futures_symbol: str
    futures_price: float = Field(gt=0)
    contract_size: float = Field(gt=0)
    futures_volatility: float = Field(ge=0)
    correlation: float = Field(
        default=1.0, ge=-1.0, le=1.0, description="Futures-to-input correlation; below 1.0 leaves basis risk."
    )
    hedge_ratio: float | None = Field(
        default=None, description="Overrides the minimum-variance ratio. Use 1.0 for a naive hedge."
    )


class HedgeRequest(ArbitrageRequest):
    """Price a route and evaluate a hedging programme over it."""

    #: Which route to hedge: 0 is the cheapest option returned by the search.
    route_index: Annotated[int, Field(ge=0)] = 0
    horizon_days: int | None = Field(
        default=None,
        ge=1,
        description="Risk horizon in trading days. Defaults to the route's transit duration.",
    )
    fx: FxHedgePayload | None = None
    commodity: CommodityHedgePayload | None = None
    revenue_total: float | None = Field(default=None, gt=0, description="Needed for margin figures.")
    confidence: Annotated[float, Field(gt=0, lt=1)] = 0.99
    simulations: Annotated[int, Field(ge=1_000, le=500_000)] = 50_000
    factor_correlation: Annotated[float, Field(ge=-1, le=1)] = 0.0


class VarResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    confidence: float
    horizon_days: int
    value_at_risk: float = Field(description="Loss threshold, reported positive.")
    expected_shortfall: float = Field(description="Mean loss beyond the VaR threshold, reported positive.")
    mean_pnl: float
    method: str
    simulations: int | None
    expected_shortfall_stderr: float | None
    percentiles: dict[str, float]


class FuturesHedgeResponse(BaseModel):
    symbol: str
    hedge_ratio: float
    contracts: int
    hedged_quantity: float
    residual_quantity: float
    variance_reduction: float
    notional: float


class HedgeResponse(BaseModel):
    route: RouteResponse
    units: float
    physical_landed_cost: float
    fx_premium: float
    fx_option_value: float
    fx_delta: float
    net_landed_cost: float = Field(description="Physical landed cost plus hedge premiums.")
    worst_case_landed_cost: float | None = Field(
        description="Null when a knock-out barrier leaves the tail open, so the loss is unbounded."
    )
    protection_is_capped: bool
    commodity_hedge: FuturesHedgeResponse | None
    unhedged_risk: VarResponse | None
    hedged_risk: VarResponse | None
    parametric_risk: VarResponse | None = Field(
        default=None,
        description=(
            "Delta-normal VaR on the same unhedged exposure. Differs from `unhedged_risk` by "
            "convention (normal vs lognormal returns), not by error; the gap widens with horizon "
            "and delta-normal is the conservative one."
        ),
    )
    locked_margin_pct: float | None
    unhedged_margin_pct: float | None
    warnings: list[str]


# --------------------------------------------------------------------------------------------
# QUBO and analysis
# --------------------------------------------------------------------------------------------


class QuboRequest(NetworkSource):
    """Build and classically solve the QUBO form of route selection."""

    origin_node_id: str
    destination_node_id: str
    basis: CostBasisPayload
    penalty: float | None = Field(
        default=None, description="Flow-constraint weight. Defaults above the cost of using every lane."
    )
    required_node_attributes: list[str] = Field(default_factory=list)
    solve: bool = Field(default=True, description="Set false to return the matrix without solving.")
    include_matrix: bool = Field(default=False, description="Include the full QUBO matrix in the response.")
    include_ising: bool = Field(
        default=False,
        description=(
            "Include the Ising form (h, J, offset) — the shape a quantum annealer or QAOA circuit "
            "consumes. Exactly equivalent to the QUBO under x_i = (1 - s_i) / 2."
        ),
    )
    seed: int | None = None


class QuboResponse(BaseModel):
    variables: int = Field(description="One binary variable per lane.")
    lane_ids: list[str]
    offset: float
    penalty: float
    matrix: list[list[float]] | None = Field(
        default=None, description="Upper-triangular QUBO, present only when include_matrix is set."
    )
    ising_h: list[float] | None = Field(default=None, description="Ising local biases.")
    ising_j: list[list[float]] | None = Field(default=None, description="Ising coupler strengths (upper-triangular).")
    ising_offset: float | None = Field(default=None, description="Constant term; a quantum backend ignores it.")
    assignment: list[int] | None = None
    energy: float | None = None
    selected_lane_ids: list[str] | None = None
    node_sequence: list[str] | None = None
    is_valid_path: bool | None = None
    method: str | None = None
    evaluations: int | None = None
    violations: list[str] | None = None


class BottleneckRequest(NetworkSource):
    origin_node_id: str
    destination_node_id: str
    basis: CostBasisPayload
    required_node_attributes: list[str] = Field(default_factory=list)


class BottleneckResponse(BaseModel):
    bottleneck_node_ids: list[str]
    bottleneck_node_names: list[str]
    min_hop_paths: list[list[str]] = Field(description="Node sequences achieving the fewest hops.")
    min_hop_count: int | None
    compliance_chains: list[list[str]] = Field(
        description="Chains whose every node after the origin carries all required attributes."
    )


class HealthResponse(BaseModel):
    status: Literal["ok", "degraded"]
    database: Literal["connected", "not_configured", "unavailable"]
    detail: dict[str, Any] = Field(default_factory=dict)
