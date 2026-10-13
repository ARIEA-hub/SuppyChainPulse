"""Generalised Black-Scholes-Merton pricing with cost of carry (spec §3.5).

The cost-of-carry form covers every underlying this service hedges with one set of formulas:

============================  ===========================
Underlying                    Cost of carry ``b``
============================  ===========================
Non-dividend equity           ``b = r``
FX (Garman-Kohlhagen)         ``b = r_domestic - r_foreign``
Commodity future (Black-76)   ``b = 0``
============================  ===========================

Prices are per unit of the underlying, in domestic currency. For FX, quote the spot as *domestic
currency per unit of foreign currency* — an importer settling in a foreign currency is short that
currency, and hedges the cost of buying it with a **call**.

These are model prices under the Black-Scholes assumptions (lognormal underlying, constant
volatility and rates, frictionless continuous trading). Real quotes differ — volatility smile
alone moves barrier options materially. Treat the output as a decision input, not a dealable price.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from enum import StrEnum
from statistics import NormalDist

_NORMAL = NormalDist()

#: Below this, time-to-expiry or volatility is treated as zero and intrinsic value is returned.
EPSILON = 1e-12


def norm_cdf(x: float) -> float:
    """Standard normal CDF."""
    return _NORMAL.cdf(x)


def norm_pdf(x: float) -> float:
    """Standard normal PDF."""
    return math.exp(-0.5 * x * x) / math.sqrt(2.0 * math.pi)


class OptionType(StrEnum):
    CALL = "call"
    PUT = "put"

    @property
    def phi(self) -> float:
        """+1 for a call, -1 for a put; the sign convention used throughout the barrier formulas."""
        return 1.0 if self is OptionType.CALL else -1.0


@dataclass(frozen=True, slots=True)
class BlackScholesInputs:
    """Inputs to the generalised model.

    Attributes:
        spot: Current underlying price, ``S``.
        strike: Exercise price, ``X``.
        time_to_expiry: Year fraction to expiry, ``T``.
        volatility: Annualised lognormal volatility, ``sigma``.
        rate: Domestic risk-free rate used for discounting, ``r``.
        carry: Cost of carry ``b``. Defaults to ``rate`` (non-dividend-paying underlying).
    """

    spot: float
    strike: float
    time_to_expiry: float
    volatility: float
    rate: float
    carry: float | None = None

    def __post_init__(self) -> None:
        if self.spot <= 0:
            raise ValueError("spot must be > 0")
        if self.strike <= 0:
            raise ValueError("strike must be > 0")
        if self.time_to_expiry < 0:
            raise ValueError("time_to_expiry must be >= 0")
        if self.volatility < 0:
            raise ValueError("volatility must be >= 0")

    @property
    def b(self) -> float:
        return self.rate if self.carry is None else self.carry

    @property
    def is_degenerate(self) -> bool:
        """True when the option has no optionality left (no time or no volatility)."""
        return self.time_to_expiry <= EPSILON or self.volatility <= EPSILON


def from_fx(
    spot: float,
    strike: float,
    time_to_expiry: float,
    volatility: float,
    domestic_rate: float,
    foreign_rate: float,
) -> BlackScholesInputs:
    """Garman-Kohlhagen inputs: carry is the interest-rate differential."""
    return BlackScholesInputs(
        spot=spot,
        strike=strike,
        time_to_expiry=time_to_expiry,
        volatility=volatility,
        rate=domestic_rate,
        carry=domestic_rate - foreign_rate,
    )


def _intrinsic(inputs: BlackScholesInputs, option: OptionType) -> float:
    """Discounted intrinsic value, used when time or volatility has collapsed."""
    forward = inputs.spot * math.exp(inputs.b * inputs.time_to_expiry)
    payoff = max(option.phi * (forward - inputs.strike), 0.0)
    return payoff * math.exp(-inputs.rate * inputs.time_to_expiry)


def d1_d2(inputs: BlackScholesInputs) -> tuple[float, float]:
    """The standard ``d1``/``d2`` terms."""
    sqrt_t = inputs.volatility * math.sqrt(inputs.time_to_expiry)
    d1 = (
        math.log(inputs.spot / inputs.strike)
        + (inputs.b + 0.5 * inputs.volatility**2) * inputs.time_to_expiry
    ) / sqrt_t
    return d1, d1 - sqrt_t


def price(inputs: BlackScholesInputs, option: OptionType) -> float:
    """Price of a European vanilla option."""
    if inputs.is_degenerate:
        return _intrinsic(inputs, option)
    d1, d2 = d1_d2(inputs)
    phi = option.phi
    carry_discount = math.exp((inputs.b - inputs.rate) * inputs.time_to_expiry)
    return phi * (
        inputs.spot * carry_discount * norm_cdf(phi * d1)
        - inputs.strike * math.exp(-inputs.rate * inputs.time_to_expiry) * norm_cdf(phi * d2)
    )


def delta(inputs: BlackScholesInputs, option: OptionType) -> float:
    """Sensitivity of price to a unit move in spot. Drives the delta-normal VaR approximation."""
    if inputs.is_degenerate:
        forward = inputs.spot * math.exp(inputs.b * inputs.time_to_expiry)
        in_the_money = (forward > inputs.strike) if option is OptionType.CALL else (forward < inputs.strike)
        return option.phi * math.exp((inputs.b - inputs.rate) * inputs.time_to_expiry) if in_the_money else 0.0
    d1, _ = d1_d2(inputs)
    return option.phi * math.exp((inputs.b - inputs.rate) * inputs.time_to_expiry) * norm_cdf(option.phi * d1)


def vega(inputs: BlackScholesInputs) -> float:
    """Sensitivity of price to a 1.0 (i.e. 100 vol point) change in volatility."""
    if inputs.is_degenerate:
        return 0.0
    d1, _ = d1_d2(inputs)
    return (
        inputs.spot
        * math.exp((inputs.b - inputs.rate) * inputs.time_to_expiry)
        * norm_pdf(d1)
        * math.sqrt(inputs.time_to_expiry)
    )


def forward_price(spot: float, carry: float, time_to_expiry: float) -> float:
    """Model forward/futures price implied by the cost of carry."""
    return spot * math.exp(carry * time_to_expiry)
