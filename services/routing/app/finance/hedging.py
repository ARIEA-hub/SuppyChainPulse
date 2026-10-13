"""Hedged landed cost, locked margin and risk (spec §3.5).

Implements::

    Net Landed Cost = Physical Landed Cost + FX Option adjustment + Commodity Futures adjustment

and produces the three figures the Supply Chain Director persona is measured on: landed-cost
reduction in currency, locked net profit margin as a percentage, and Value-at-Risk.

The mechanics for an importer paying in a foreign currency
---------------------------------------------------------
Settling ``N`` units of foreign currency at a future rate ``S_T`` costs ``N * S_T``; the risk is
``S_T`` rising. Buying a **call** on the foreign currency at strike ``K`` pays ``N * max(S_T - K, 0)``,
so the net settlement becomes ``N * min(S_T, K)`` — capped at ``N * K``, for a known premium.

A knock-out barrier makes that premium cheaper and the protection conditional: above the barrier
the option is extinguished and the exposure is open again, *in exactly the scenario it was bought
to cover*. `HedgeEvaluation.protection_is_capped` marks that case, and the worst case is then
reported as unbounded rather than as a reassuring number.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from ..domain.models import Route
from .barrier import BarrierType, price_barrier
from .black_scholes import BlackScholesInputs, OptionType, delta, from_fx, price as vanilla_price
from .futures import CommodityExposure, FuturesContract, FuturesHedge, build_hedge
from .var import (
    TRADING_DAYS_PER_YEAR,
    FactorPaths,
    RiskFactor,
    VarResult,
    monte_carlo_var,
    parametric_var,
)

FX_FACTOR = "fx"
COMMODITY_FACTOR = "commodity"


@dataclass(frozen=True, slots=True)
class FxHedgeSpec:
    """An FX option hedge on the foreign-currency portion of a procurement.

    Attributes:
        pair: Label such as ``"INR/USD"``.
        notional_foreign: Units of foreign currency to be settled.
        spot: Current rate, quoted as **domestic currency per unit of foreign currency**.
        strike: Option strike in the same quote convention.
        volatility: Annualised FX volatility.
        domestic_rate: Domestic risk-free rate.
        foreign_rate: Foreign risk-free rate.
        option_type: ``CALL`` protects a buyer of foreign currency; ``PUT`` protects a seller.
        barrier_type: Set for a knock-in/knock-out structure, else ``None`` for a vanilla.
        barrier: Barrier level, required when `barrier_type` is set.
        rebate: Cash paid if a knock-out triggers.
    """

    pair: str
    notional_foreign: float
    spot: float
    strike: float
    volatility: float
    domestic_rate: float
    foreign_rate: float
    option_type: OptionType = OptionType.CALL
    barrier_type: BarrierType | None = None
    barrier: float | None = None
    rebate: float = 0.0

    def __post_init__(self) -> None:
        if self.notional_foreign < 0:
            raise ValueError("notional_foreign must be >= 0")
        if self.barrier_type is not None and self.barrier is None:
            raise ValueError("barrier is required when barrier_type is set")

    def inputs(self, time_to_expiry: float) -> BlackScholesInputs:
        return from_fx(
            spot=self.spot,
            strike=self.strike,
            time_to_expiry=time_to_expiry,
            volatility=self.volatility,
            domestic_rate=self.domestic_rate,
            foreign_rate=self.foreign_rate,
        )

    @property
    def is_knock_out(self) -> bool:
        return self.barrier_type is not None and not self.barrier_type.is_knock_in


@dataclass(slots=True)
class HedgeEvaluation:
    """Cost, margin and risk of one route under a hedging programme."""

    route_lane_ids: tuple[str, ...]
    units: float
    #: Physical landed cost at today's rates, before any hedge.
    physical_landed_cost: float
    #: Certain up-front cost of the option leg.
    fx_premium: float
    #: Per-unit-of-foreign-currency option value; the FX adjustment term of the spec formula.
    fx_option_value: float
    fx_delta: float
    commodity_hedge: FuturesHedge | None
    #: Physical cost plus hedge premiums — the spec's Net Landed Cost.
    net_landed_cost: float
    #: Cost if every hedged factor moves maximally against the position. ``None`` when a
    #: knock-out leaves the tail open, in which case the loss is not bounded.
    worst_case_landed_cost: float | None
    #: False when a knock-out barrier can extinguish protection before expiry.
    protection_is_capped: bool
    unhedged_risk: VarResult | None = None
    hedged_risk: VarResult | None = None
    #: Delta-normal VaR on the same unhedged exposure. Shown beside `unhedged_risk` so an operator
    #: can see both conventions; see the warning on `var.parametric_var` for why they differ.
    parametric_risk: VarResult | None = None
    locked_margin_pct: float | None = None
    unhedged_margin_pct: float | None = None
    warnings: tuple[str, ...] = ()


def price_fx_hedge(spec: FxHedgeSpec, horizon_days: int) -> tuple[float, float]:
    """Return ``(option value per unit of foreign currency, delta)`` for `spec`.

    Delta comes from the vanilla even for barrier structures: it is used only to size the
    delta-normal comparison, and a barrier delta is unstable near the knock-out level.
    """
    time_to_expiry = horizon_days / TRADING_DAYS_PER_YEAR
    inputs = spec.inputs(time_to_expiry)
    if spec.barrier_type is None:
        value = vanilla_price(inputs, spec.option_type)
    else:
        assert spec.barrier is not None  # enforced in __post_init__
        value = price_barrier(inputs, spec.option_type, spec.barrier_type, spec.barrier, spec.rebate)
    return value, delta(inputs, spec.option_type)


def _fx_settlement_cost(spec: FxHedgeSpec, rate: np.ndarray, knocked_out: np.ndarray | None) -> np.ndarray:
    """Domestic-currency cost of settling the foreign notional at `rate`, after option payoff."""
    gross = spec.notional_foreign * rate
    if spec.option_type is OptionType.CALL:
        payoff = np.maximum(rate - spec.strike, 0.0)
    else:
        payoff = np.maximum(spec.strike - rate, 0.0)
    payoff = payoff * spec.notional_foreign
    if knocked_out is not None:
        payoff = np.where(knocked_out, spec.rebate * spec.notional_foreign, payoff)
    # A put protects a seller of foreign currency, so its payoff offsets revenue rather than cost;
    # for the cost view both are a reduction in net outflow.
    return gross - payoff


def evaluate_hedge(
    route: Route,
    units: float,
    *,
    horizon_days: int | None = None,
    fx: FxHedgeSpec | None = None,
    commodity: CommodityExposure | None = None,
    futures: FuturesContract | None = None,
    hedge_ratio: float | None = None,
    revenue_total: float | None = None,
    confidence: float = 0.99,
    simulations: int = 50_000,
    correlation: float = 0.0,
    seed: int | None = None,
) -> HedgeEvaluation:
    """Price `route` for `units` under an optional FX and commodity hedging programme.

    Args:
        route: A priced route from the graph search.
        units: Quantity procured.
        horizon_days: Risk horizon in trading days. Defaults to the route's transit duration,
            converted to trading days, which is the period the cost is actually exposed for.
        fx: FX option hedge, if any.
        commodity: Physical commodity exposure inside the goods, if any.
        futures: Instrument used to hedge `commodity`.
        hedge_ratio: Override for the minimum-variance futures ratio.
        revenue_total: Contracted sale value, needed for the margin figures.
        confidence: VaR/ES confidence level.
        simulations: Monte Carlo scenario count.
        correlation: Correlation between the FX and commodity factors.
        seed: Seed for reproducibility.
    """
    if units <= 0:
        raise ValueError("units must be > 0")

    if horizon_days is None:
        # Calendar transit days -> trading days, floored at one so a same-day route still has risk.
        horizon_days = max(1, round(route.total_transit_days * TRADING_DAYS_PER_YEAR / 365))

    physical = route.total_landed_cost(units)
    warnings: list[str] = []

    fx_value = fx_delta_value = fx_premium = 0.0
    if fx is not None:
        fx_value, fx_delta_value = price_fx_hedge(fx, horizon_days)
        fx_premium = fx_value * fx.notional_foreign

    commodity_hedge: FuturesHedge | None = None
    if commodity is not None and futures is not None:
        commodity_hedge = build_hedge(commodity, futures, hedge_ratio=hedge_ratio)
        if commodity_hedge.residual_quantity:
            warnings.append(
                f"{commodity_hedge.residual_quantity:,.2f} units of {commodity.commodity} remain unhedged "
                f"after rounding to whole contracts."
            )
        if futures.correlation < 1.0:
            warnings.append(
                f"Basis risk: {futures.symbol} correlates {futures.correlation:.2f} with "
                f"{commodity.commodity}; {1 - futures.correlation**2:.0%} of price variance is unhedged."
            )

    net_landed_cost = physical + fx_premium

    # Worst case is only bounded when nothing can extinguish the protection early.
    protection_is_capped = fx is None or not fx.is_knock_out
    worst_case: float | None = None
    if protection_is_capped:
        worst_case = net_landed_cost
        if fx is not None and fx.option_type is OptionType.CALL:
            # The capped settlement replaces the foreign leg valued at today's spot.
            worst_case += fx.notional_foreign * (fx.strike - fx.spot)
    else:
        warnings.append(
            "FX protection uses a knock-out barrier: above the barrier the option is extinguished "
            "and the exposure reopens. Worst-case cost is unbounded; rely on the VaR/ES figures."
        )

    unhedged_risk = hedged_risk = parametric_risk = None
    factors: list[RiskFactor] = []
    if fx is not None and fx.volatility > 0 and fx.notional_foreign > 0:
        factors.append(RiskFactor(FX_FACTOR, fx.spot, fx.volatility))
    if commodity is not None and commodity.volatility > 0 and commodity.quantity > 0:
        factors.append(RiskFactor(COMMODITY_FACTOR, commodity.spot_price, commodity.volatility))

    if factors:
        names = [f.name for f in factors]
        matrix = np.eye(len(factors))
        if len(factors) == 2:
            matrix[0, 1] = matrix[1, 0] = correlation
        # Barrier monitoring needs intermediate points; a linear book only needs the endpoint.
        steps = horizon_days if (fx is not None and fx.barrier_type is not None) else 0

        def _pnl(paths: dict[str, FactorPaths], *, hedged: bool) -> np.ndarray:
            """Signed P&L versus today's cost. Losses (cost increases) are negative."""
            total = np.zeros(simulations)
            if FX_FACTOR in names and fx is not None:
                path = paths[FX_FACTOR]
                baseline = fx.notional_foreign * fx.spot
                if hedged:
                    knocked_out = None
                    if fx.barrier_type is not None and fx.barrier is not None:
                        touched = (
                            path.running_min <= fx.barrier
                            if fx.barrier_type.is_down
                            else path.running_max >= fx.barrier
                        )
                        knocked_out = touched if not fx.barrier_type.is_knock_in else ~touched
                    cost = _fx_settlement_cost(fx, path.terminal, knocked_out)
                else:
                    cost = fx.notional_foreign * path.terminal
                total += baseline - cost
            if COMMODITY_FACTOR in names and commodity is not None:
                path = paths[COMMODITY_FACTOR]
                move = path.terminal - commodity.spot_price
                total += -commodity.quantity * move
                if hedged and commodity_hedge is not None:
                    total += commodity_hedge.pnl(path.terminal)
            return total

        unhedged_risk = monte_carlo_var(
            factors,
            lambda paths: _pnl(paths, hedged=False),
            horizon_days,
            correlation=matrix,
            confidence=confidence,
            simulations=simulations,
            steps=steps,
            seed=seed,
        )
        hedged_risk = monte_carlo_var(
            factors,
            lambda paths: _pnl(paths, hedged=True),
            horizon_days,
            correlation=matrix,
            confidence=confidence,
            simulations=simulations,
            steps=steps,
            seed=seed,
        )

        # Delta-normal comparison on the same unhedged exposure. Portfolio sigma combines each
        # factor's notional through the correlation matrix:  sigma_p^2 = w' C w, with w the
        # volatility-weighted notionals.
        notionals = []
        for factor in factors:
            if factor.name == FX_FACTOR and fx is not None:
                notionals.append(fx.notional_foreign * fx.spot * fx.volatility)
            elif commodity is not None:
                notionals.append(commodity.quantity * commodity.spot_price * commodity.volatility)
        weights = np.array(notionals)
        portfolio_sigma = float(np.sqrt(max(weights @ matrix @ weights, 0.0)))
        if portfolio_sigma > 0:
            # parametric_var scales by volatility * value; pass the sigma directly as a unit exposure.
            parametric_risk = parametric_var(1.0, portfolio_sigma, horizon_days, confidence)

    locked_margin = unhedged_margin = None
    if revenue_total:
        unhedged_margin = (revenue_total - physical) / revenue_total * 100.0
        if worst_case is not None:
            locked_margin = (revenue_total - worst_case) / revenue_total * 100.0

    return HedgeEvaluation(
        route_lane_ids=route.lane_ids,
        units=units,
        physical_landed_cost=physical,
        fx_premium=fx_premium,
        fx_option_value=fx_value,
        fx_delta=fx_delta_value,
        commodity_hedge=commodity_hedge,
        net_landed_cost=net_landed_cost,
        worst_case_landed_cost=worst_case,
        protection_is_capped=protection_is_capped,
        unhedged_risk=unhedged_risk,
        hedged_risk=hedged_risk,
        parametric_risk=parametric_risk,
        locked_margin_pct=locked_margin,
        unhedged_margin_pct=unhedged_margin,
        warnings=tuple(warnings),
    )
