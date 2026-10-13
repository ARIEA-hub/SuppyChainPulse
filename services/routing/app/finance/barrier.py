"""Closed-form barrier option pricing — Reiner & Rubinstein (1991) (spec §3.5).

Spec §3.5 calls for "FX Put/Call Barrier Options" to auto-hedge currency moves during transit.
Barrier options fit the problem because the exposure itself is conditional: a knock-out call is
materially cheaper than a vanilla, and the scenarios where it dies are often scenarios where the
hedge was not needed. The trade-off is gap risk — the protection disappears exactly at the barrier.

All eight single-barrier types are priced from six shared terms (A-F), selected by the position of
the strike relative to the barrier. Two invariants govern the implementation and are asserted in
the tests:

* **In-out parity** — ``knock_in + knock_out == vanilla`` at zero rebate, for every type.
* **Monte Carlo agreement** — each closed form matches a simulation using the Broadie-Glasserman-Kou
  continuity correction.

Continuous monitoring is assumed. Real contracts usually monitor discretely (daily fixes), which
makes knock-outs worth more and knock-ins less than these values; `discrete_barrier_adjustment`
converts a discretely monitored barrier into the equivalent continuous one.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from enum import StrEnum

from .black_scholes import (
    EPSILON,
    BlackScholesInputs,
    OptionType,
    norm_cdf,
    price as vanilla_price,
)

#: Broadie-Glasserman-Kou constant, ``zeta(1/2)/sqrt(2*pi)``.
BGK_CONSTANT = 0.5825971249


class BarrierType(StrEnum):
    DOWN_AND_IN = "down_and_in"
    DOWN_AND_OUT = "down_and_out"
    UP_AND_IN = "up_and_in"
    UP_AND_OUT = "up_and_out"

    @property
    def eta(self) -> float:
        """+1 when the barrier is approached from above (down), -1 from below (up)."""
        return 1.0 if self.is_down else -1.0

    @property
    def is_down(self) -> bool:
        return self in (BarrierType.DOWN_AND_IN, BarrierType.DOWN_AND_OUT)

    @property
    def is_knock_in(self) -> bool:
        return self in (BarrierType.DOWN_AND_IN, BarrierType.UP_AND_IN)

    @property
    def opposite(self) -> BarrierType:
        """The complementary type, i.e. the other half of in-out parity."""
        return {
            BarrierType.DOWN_AND_IN: BarrierType.DOWN_AND_OUT,
            BarrierType.DOWN_AND_OUT: BarrierType.DOWN_AND_IN,
            BarrierType.UP_AND_IN: BarrierType.UP_AND_OUT,
            BarrierType.UP_AND_OUT: BarrierType.UP_AND_IN,
        }[self]


@dataclass(frozen=True, slots=True)
class _Terms:
    """The six Reiner-Rubinstein building blocks for one (option, barrier) pair."""

    A: float
    B: float
    C: float
    D: float
    E: float
    F: float


def _build_terms(
    inputs: BlackScholesInputs,
    option: OptionType,
    barrier_type: BarrierType,
    barrier: float,
    rebate: float,
) -> _Terms:
    spot, strike = inputs.spot, inputs.strike
    time, sigma, rate, carry = inputs.time_to_expiry, inputs.volatility, inputs.rate, inputs.b
    phi, eta = option.phi, barrier_type.eta

    sqt = sigma * math.sqrt(time)
    mu = (carry - 0.5 * sigma**2) / sigma**2
    # Negative rates can drive the radicand below zero; clamp so lambda stays real.
    lam = math.sqrt(max(mu**2 + 2.0 * rate / sigma**2, 0.0))

    x1 = math.log(spot / strike) / sqt + (1.0 + mu) * sqt
    x2 = math.log(spot / barrier) / sqt + (1.0 + mu) * sqt
    y1 = math.log(barrier**2 / (spot * strike)) / sqt + (1.0 + mu) * sqt
    y2 = math.log(barrier / spot) / sqt + (1.0 + mu) * sqt
    z = math.log(barrier / spot) / sqt + lam * sqt

    carry_discount = math.exp((carry - rate) * time)
    discount = math.exp(-rate * time)
    ratio = barrier / spot

    return _Terms(
        A=phi * spot * carry_discount * norm_cdf(phi * x1)
        - phi * strike * discount * norm_cdf(phi * (x1 - sqt)),
        B=phi * spot * carry_discount * norm_cdf(phi * x2)
        - phi * strike * discount * norm_cdf(phi * (x2 - sqt)),
        C=phi * spot * carry_discount * ratio ** (2.0 * (mu + 1.0)) * norm_cdf(eta * y1)
        - phi * strike * discount * ratio ** (2.0 * mu) * norm_cdf(eta * (y1 - sqt)),
        D=phi * spot * carry_discount * ratio ** (2.0 * (mu + 1.0)) * norm_cdf(eta * y2)
        - phi * strike * discount * ratio ** (2.0 * mu) * norm_cdf(eta * (y2 - sqt)),
        E=rebate * discount * (norm_cdf(eta * (x2 - sqt)) - ratio ** (2.0 * mu) * norm_cdf(eta * (y2 - sqt))),
        F=rebate
        * (ratio ** (mu + lam) * norm_cdf(eta * z) + ratio ** (mu - lam) * norm_cdf(eta * (z - 2.0 * lam * sqt))),
    )


def _combine(terms: _Terms, option: OptionType, barrier_type: BarrierType, strike_above_barrier: bool) -> float:
    """Select the Reiner-Rubinstein combination for this option/barrier/strike arrangement."""
    t = terms
    call = option is OptionType.CALL

    match (barrier_type, call, strike_above_barrier):
        # --- knock-in ---------------------------------------------------------------------
        case (BarrierType.DOWN_AND_IN, True, True):
            return t.C + t.E
        case (BarrierType.DOWN_AND_IN, True, False):
            return t.A - t.B + t.D + t.E
        case (BarrierType.UP_AND_IN, True, True):
            return t.A + t.E
        case (BarrierType.UP_AND_IN, True, False):
            return t.B - t.C + t.D + t.E
        case (BarrierType.DOWN_AND_IN, False, True):
            return t.B - t.C + t.D + t.E
        case (BarrierType.DOWN_AND_IN, False, False):
            return t.A + t.E
        case (BarrierType.UP_AND_IN, False, True):
            return t.A - t.B + t.D + t.E
        case (BarrierType.UP_AND_IN, False, False):
            return t.C + t.E
        # --- knock-out --------------------------------------------------------------------
        case (BarrierType.DOWN_AND_OUT, True, True):
            return t.A - t.C + t.F
        case (BarrierType.DOWN_AND_OUT, True, False):
            return t.B - t.D + t.F
        case (BarrierType.UP_AND_OUT, True, True):
            # Any path finishing above the strike must first cross the lower barrier and die,
            # so only the rebate has value.
            return t.F
        case (BarrierType.UP_AND_OUT, True, False):
            return t.A - t.B + t.C - t.D + t.F
        case (BarrierType.DOWN_AND_OUT, False, True):
            return t.A - t.B + t.C - t.D + t.F
        case (BarrierType.DOWN_AND_OUT, False, False):
            return t.F
        case (BarrierType.UP_AND_OUT, False, True):
            return t.B - t.D + t.F
        case (BarrierType.UP_AND_OUT, False, False):
            return t.A - t.C + t.F
        case _:  # pragma: no cover - match is exhaustive over the enum
            raise ValueError(f"unhandled barrier combination: {barrier_type}, {option}")


def barrier_already_touched(spot: float, barrier: float, barrier_type: BarrierType) -> bool:
    """True when the barrier condition is satisfied at inception, so the option is settled."""
    return spot <= barrier if barrier_type.is_down else spot >= barrier


def price_barrier(
    inputs: BlackScholesInputs,
    option: OptionType,
    barrier_type: BarrierType,
    barrier: float,
    rebate: float = 0.0,
) -> float:
    """Price a single-barrier European option.

    Args:
        inputs: Underlying, strike, expiry, volatility, rate and carry.
        option: Call or put.
        barrier_type: Knock direction and in/out behaviour.
        barrier: The barrier level ``H``.
        rebate: Cash paid if a knock-out is triggered, or if a knock-in never triggers.

    Returns:
        Present value per unit of the underlying.
    """
    if barrier <= 0:
        raise ValueError("barrier must be > 0")

    if barrier_already_touched(inputs.spot, barrier, barrier_type):
        # The barrier event has already occurred: a knock-in becomes a plain vanilla, and a
        # knock-out is extinguished, paying its rebate immediately (undiscounted).
        return vanilla_price(inputs, option) if barrier_type.is_knock_in else rebate

    if inputs.is_degenerate:
        # No time or no volatility: the barrier can never be reached, so a knock-out survives as
        # a vanilla and a knock-in expires worthless against its rebate.
        if barrier_type.is_knock_in:
            return rebate * math.exp(-inputs.rate * inputs.time_to_expiry)
        return vanilla_price(inputs, option)

    terms = _build_terms(inputs, option, barrier_type, barrier, rebate)
    value = _combine(terms, option, barrier_type, strike_above_barrier=inputs.strike > barrier)
    # Analytic combinations can return values a rounding error below zero for deep-OTM cases.
    return max(value, 0.0)


def discrete_barrier_adjustment(
    barrier: float,
    volatility: float,
    time_to_expiry: float,
    monitoring_points: int,
    barrier_type: BarrierType,
) -> float:
    """Shift a discretely monitored barrier to its continuously monitored equivalent.

    Broadie, Glasserman & Kou (1997): ``H_adj = H * exp(±0.5826 * sigma * sqrt(T/m))``, shifted
    away from the spot for a knock-out (harder to breach) and toward it for a knock-in. Pass the
    result to `price_barrier` to price a daily- or weekly-monitored contract.
    """
    if monitoring_points <= 0:
        raise ValueError("monitoring_points must be > 0")
    if time_to_expiry <= EPSILON or volatility <= EPSILON:
        return barrier
    shift = BGK_CONSTANT * volatility * math.sqrt(time_to_expiry / monitoring_points)
    # A down barrier moves down (further from spot); an up barrier moves up.
    return barrier * math.exp(-shift if barrier_type.is_down else shift)
