"""Commodity futures hedging (spec §3.5).

Trades consume physical inputs — copper, steel, aluminium — whose price moves between quoting a
bid and taking delivery. A long futures position offsets that: if the input price rises, the
futures gain funds the higher purchase cost.

Two frictions are modelled explicitly because they are what makes a hedge imperfect in practice:

* **Basis risk** — the hedge instrument (an exchange-traded contract) is not the exact input
  bought. The minimum-variance hedge ratio scales the position by their correlation, and anything
  the correlation leaves unexplained stays unhedged.
* **Contract granularity** — futures trade in fixed lot sizes, so the position cannot match the
  exposure exactly. The residual is reported rather than rounded away.
"""

from __future__ import annotations

import math
from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class CommodityExposure:
    """Physical input price exposure embedded in a procurement.

    Attributes:
        commodity: Label, e.g. ``"copper"``.
        quantity: Units of the commodity consumed (contract-size units, e.g. tonnes).
        spot_price: Current price per unit.
        volatility: Annualised volatility of the input's own price.
    """

    commodity: str
    quantity: float
    spot_price: float
    volatility: float

    def __post_init__(self) -> None:
        if self.quantity < 0:
            raise ValueError("quantity must be >= 0")
        if self.spot_price <= 0:
            raise ValueError("spot_price must be > 0")
        if self.volatility < 0:
            raise ValueError("volatility must be >= 0")

    @property
    def notional(self) -> float:
        return self.quantity * self.spot_price


@dataclass(frozen=True, slots=True)
class FuturesContract:
    """The hedging instrument.

    Attributes:
        symbol: Contract identifier, e.g. ``"HG"`` for COMEX copper.
        price: Current futures price per unit.
        contract_size: Units of the commodity per contract.
        volatility: Annualised volatility of the futures price.
        correlation: Correlation between futures and the actual input price. ``1.0`` means a
            perfect hedge; anything lower leaves basis risk.
    """

    symbol: str
    price: float
    contract_size: float
    volatility: float
    correlation: float = 1.0

    def __post_init__(self) -> None:
        if self.price <= 0:
            raise ValueError("price must be > 0")
        if self.contract_size <= 0:
            raise ValueError("contract_size must be > 0")
        if not -1.0 <= self.correlation <= 1.0:
            raise ValueError("correlation must lie in [-1, 1]")


@dataclass(frozen=True, slots=True)
class FuturesHedge:
    """A sized futures hedge and the exposure it leaves behind."""

    contract: FuturesContract
    hedge_ratio: float
    #: Signed contract count; positive is long. Integral, because contracts are indivisible.
    contracts: int
    #: Commodity units the rounded position covers.
    hedged_quantity: float
    #: Commodity units left unhedged by rounding and by the hedge ratio.
    residual_quantity: float
    #: Fraction of exposure variance the hedge removes, ``rho^2``.
    variance_reduction: float

    def pnl(self, futures_price_at_close: float) -> float:
        """Mark-to-market profit of the futures leg at `futures_price_at_close`."""
        return self.contracts * self.contract.contract_size * (futures_price_at_close - self.contract.price)

    def notional(self) -> float:
        return abs(self.contracts) * self.contract.contract_size * self.contract.price


def minimum_variance_hedge_ratio(exposure: CommodityExposure, contract: FuturesContract) -> float:
    """``h* = rho * sigma_spot / sigma_futures`` — the ratio minimising hedged-position variance.

    Returns 0 when the futures has no volatility, since a constant instrument hedges nothing.
    """
    if contract.volatility <= 0:
        return 0.0
    return contract.correlation * exposure.volatility / contract.volatility


def build_hedge(
    exposure: CommodityExposure,
    contract: FuturesContract,
    *,
    hedge_ratio: float | None = None,
) -> FuturesHedge:
    """Size a long futures hedge against `exposure`.

    Args:
        exposure: The physical input exposure to offset.
        contract: The instrument used.
        hedge_ratio: Override for the minimum-variance ratio; use ``1.0`` for a naive
            one-for-one hedge.
    """
    ratio = minimum_variance_hedge_ratio(exposure, contract) if hedge_ratio is None else hedge_ratio
    target_quantity = exposure.quantity * ratio
    contracts = int(round(target_quantity / contract.contract_size))
    hedged_quantity = contracts * contract.contract_size
    return FuturesHedge(
        contract=contract,
        hedge_ratio=ratio,
        contracts=contracts,
        hedged_quantity=hedged_quantity,
        residual_quantity=exposure.quantity - hedged_quantity,
        variance_reduction=contract.correlation**2,
    )


def hedged_cost_volatility(exposure: CommodityExposure, hedge: FuturesHedge) -> float:
    """Annualised volatility, in currency, of the hedged input cost.

    Combines the unhedged portion with the basis risk on the hedged portion::

        sigma^2 = (unhedged notional * sigma_spot)^2
                + (hedged notional * sigma_spot)^2 * (1 - rho^2)
    """
    unhedged_notional = hedge.residual_quantity * exposure.spot_price
    hedged_notional = hedge.hedged_quantity * exposure.spot_price
    unhedged_variance = (unhedged_notional * exposure.volatility) ** 2
    basis_variance = (hedged_notional * exposure.volatility) ** 2 * (1.0 - hedge.contract.correlation**2)
    return math.sqrt(unhedged_variance + basis_variance)
