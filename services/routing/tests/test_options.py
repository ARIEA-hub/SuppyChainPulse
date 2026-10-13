"""Option pricing: vanilla parity, barrier in-out parity, and Monte Carlo validation.

The barrier formulas are the least self-evident code in the service, so they are checked two
independent ways: an analytic invariant (in + out == vanilla) and simulation.
"""

from __future__ import annotations

import math

import numpy as np
import pytest

from app.finance.barrier import (
    BarrierType,
    barrier_already_touched,
    discrete_barrier_adjustment,
    price_barrier,
)
from app.finance.black_scholes import (
    BlackScholesInputs,
    OptionType,
    delta,
    forward_price,
    from_fx,
    price,
    vega,
)

SPOT, TIME, RATE, CARRY, VOL = 100.0, 0.5, 0.08, 0.04, 0.25
STRIKES = (90.0, 100.0, 110.0)
DOWN_BARRIERS = (95.0, 90.0)
UP_BARRIERS = (105.0, 115.0)


def make(strike: float = 100.0, **overrides: float) -> BlackScholesInputs:
    params = {
        "spot": SPOT, "strike": strike, "time_to_expiry": TIME,
        "volatility": VOL, "rate": RATE, "carry": CARRY,
    }
    params.update(overrides)
    return BlackScholesInputs(**params)  # type: ignore[arg-type]


def monte_carlo_knockout(
    strike: float, barrier: float, *, is_down: bool, is_call: bool,
    paths: int = 400_000, steps: int = 500, seed: int = 7,
) -> tuple[float, float]:
    """Continuously-monitored knock-out price by simulation.

    Uses the Brownian-bridge first-passage probability between steps, which corrects the
    discretisation bias that would otherwise make a stepped simulation over-value knock-outs.
    """
    rng = np.random.default_rng(seed)
    dt = TIME / steps
    drift = (CARRY - 0.5 * VOL**2) * dt
    diffusion = VOL * math.sqrt(dt)
    spot = np.full(paths, SPOT)
    survival = np.ones(paths)

    for _ in range(steps):
        nxt = spot * np.exp(drift + diffusion * rng.standard_normal(paths))
        with np.errstate(divide="ignore", invalid="ignore"):
            if is_down:
                breached = nxt <= barrier
                crossing = np.exp(-2.0 * np.log(spot / barrier) * np.log(nxt / barrier) / (VOL**2 * dt))
            else:
                breached = nxt >= barrier
                crossing = np.exp(-2.0 * np.log(barrier / spot) * np.log(barrier / nxt) / (VOL**2 * dt))
        survival *= 1.0 - np.clip(np.nan_to_num(crossing, nan=1.0), 0.0, 1.0)
        survival[breached] = 0.0
        spot = nxt

    payoff = np.maximum(spot - strike, 0.0) if is_call else np.maximum(strike - spot, 0.0)
    values = math.exp(-RATE * TIME) * payoff * survival
    return float(values.mean()), float(values.std(ddof=1) / math.sqrt(paths))


class TestVanilla:
    def test_put_call_parity(self) -> None:
        for strike in STRIKES:
            inputs = make(strike)
            difference = price(inputs, OptionType.CALL) - price(inputs, OptionType.PUT)
            expected = SPOT * math.exp((CARRY - RATE) * TIME) - strike * math.exp(-RATE * TIME)
            assert difference == pytest.approx(expected, abs=1e-10)

    def test_zero_volatility_collapses_to_discounted_intrinsic(self) -> None:
        inputs = make(90.0, volatility=0.0)
        expected = (forward_price(SPOT, CARRY, TIME) - 90.0) * math.exp(-RATE * TIME)

        assert price(inputs, OptionType.CALL) == pytest.approx(expected)
        assert price(inputs, OptionType.PUT) == pytest.approx(0.0)

    def test_zero_time_collapses_to_intrinsic(self) -> None:
        assert price(make(90.0, time_to_expiry=0.0), OptionType.CALL) == pytest.approx(10.0)
        assert price(make(110.0, time_to_expiry=0.0), OptionType.CALL) == pytest.approx(0.0)

    def test_value_increases_with_volatility_and_vega_is_positive(self) -> None:
        low, high = price(make(100.0, volatility=0.15), OptionType.CALL), price(
            make(100.0, volatility=0.35), OptionType.CALL
        )

        assert high > low
        assert vega(make(100.0)) > 0

    def test_call_delta_is_bounded_and_ordered(self) -> None:
        deltas = [delta(make(strike), OptionType.CALL) for strike in STRIKES]

        assert all(0.0 <= d <= 1.0 for d in deltas)
        assert deltas[0] > deltas[1] > deltas[2]  # deeper in the money -> higher delta
        assert delta(make(100.0), OptionType.PUT) < 0.0

    def test_fx_helper_sets_carry_to_the_rate_differential(self) -> None:
        inputs = from_fx(spot=1.1, strike=1.15, time_to_expiry=0.25, volatility=0.1,
                         domestic_rate=0.05, foreign_rate=0.02)

        assert inputs.b == pytest.approx(0.03)

    @pytest.mark.parametrize("field,value", [("spot", 0.0), ("strike", -1.0), ("time_to_expiry", -0.1), ("volatility", -0.2)])
    def test_rejects_invalid_inputs(self, field: str, value: float) -> None:
        with pytest.raises(ValueError, match=field):
            make(**{field: value})


class TestBarrierParity:
    """in + out == vanilla is an exact identity; it constrains all eight combinations."""

    @pytest.mark.parametrize("option", list(OptionType))
    @pytest.mark.parametrize("knock_in", [BarrierType.DOWN_AND_IN, BarrierType.UP_AND_IN])
    def test_in_plus_out_equals_vanilla(self, option: OptionType, knock_in: BarrierType) -> None:
        barriers = DOWN_BARRIERS if knock_in.is_down else UP_BARRIERS
        for strike in STRIKES:
            for barrier in barriers:
                inputs = make(strike)
                total = price_barrier(inputs, option, knock_in, barrier) + price_barrier(
                    inputs, option, knock_in.opposite, barrier
                )
                assert total == pytest.approx(price(inputs, option), abs=1e-10)

    def test_holds_across_strike_barrier_arrangements(self) -> None:
        """Covers the X > H and X < H branches of the term table for every type."""
        for barrier in (85.0, 95.0, 99.0, 101.0, 105.0, 120.0):
            for strike in (80.0, 100.0, 125.0):
                for option in OptionType:
                    for knock_in in (BarrierType.DOWN_AND_IN, BarrierType.UP_AND_IN):
                        if barrier_already_touched(SPOT, barrier, knock_in):
                            continue
                        inputs = make(strike)
                        total = price_barrier(inputs, option, knock_in, barrier) + price_barrier(
                            inputs, option, knock_in.opposite, barrier
                        )
                        assert total == pytest.approx(price(inputs, option), abs=1e-9)


class TestBarrierStructure:
    def test_a_knock_out_is_never_worth_more_than_the_vanilla(self) -> None:
        for strike in STRIKES:
            for barrier in DOWN_BARRIERS:
                inputs = make(strike)
                assert price_barrier(inputs, OptionType.CALL, BarrierType.DOWN_AND_OUT, barrier) <= price(
                    inputs, OptionType.CALL
                ) + 1e-12

    def test_up_and_out_call_struck_above_the_barrier_is_worthless(self) -> None:
        """Any path finishing above the strike must cross the lower barrier first and die."""
        value = price_barrier(make(110.0), OptionType.CALL, BarrierType.UP_AND_OUT, 105.0)

        assert value == pytest.approx(0.0)

    def test_the_same_option_with_a_rebate_is_worth_the_rebate(self) -> None:
        value = price_barrier(make(110.0), OptionType.CALL, BarrierType.UP_AND_OUT, 105.0, rebate=3.0)

        assert 0.0 < value < 3.0  # discounted, and only paid if the barrier is hit

    def test_a_touched_knock_out_is_dead_and_a_touched_knock_in_is_vanilla(self) -> None:
        inputs = make(100.0)

        assert price_barrier(inputs, OptionType.CALL, BarrierType.DOWN_AND_OUT, 105.0, rebate=2.5) == 2.5
        assert price_barrier(inputs, OptionType.CALL, BarrierType.DOWN_AND_IN, 105.0) == pytest.approx(
            price(inputs, OptionType.CALL)
        )
        assert price_barrier(inputs, OptionType.PUT, BarrierType.UP_AND_OUT, 95.0) == 0.0

    def test_a_more_distant_knock_out_barrier_is_worth_more(self) -> None:
        near = price_barrier(make(100.0), OptionType.CALL, BarrierType.DOWN_AND_OUT, 99.0)
        far = price_barrier(make(100.0), OptionType.CALL, BarrierType.DOWN_AND_OUT, 80.0)

        assert far > near

    def test_rejects_a_non_positive_barrier(self) -> None:
        with pytest.raises(ValueError, match="barrier must be"):
            price_barrier(make(100.0), OptionType.CALL, BarrierType.DOWN_AND_OUT, 0.0)

    def test_discrete_adjustment_moves_the_barrier_away_from_spot(self) -> None:
        down = discrete_barrier_adjustment(95.0, VOL, TIME, 126, BarrierType.DOWN_AND_OUT)
        up = discrete_barrier_adjustment(105.0, VOL, TIME, 126, BarrierType.UP_AND_OUT)

        assert down < 95.0  # harder to breach when only monitored daily
        assert up > 105.0
        # A daily-monitored knock-out is therefore worth more than a continuous one.
        assert price_barrier(make(100.0), OptionType.CALL, BarrierType.DOWN_AND_OUT, down) > price_barrier(
            make(100.0), OptionType.CALL, BarrierType.DOWN_AND_OUT, 95.0
        )


@pytest.mark.slow
class TestBarrierMonteCarlo:
    """Independent numerical confirmation of the closed forms."""

    @pytest.mark.parametrize("barrier_type,is_down", [(BarrierType.DOWN_AND_OUT, True), (BarrierType.UP_AND_OUT, False)])
    @pytest.mark.parametrize("option", list(OptionType))
    def test_closed_form_matches_simulation(self, barrier_type: BarrierType, is_down: bool, option: OptionType) -> None:
        barriers = DOWN_BARRIERS if is_down else UP_BARRIERS
        for strike in STRIKES:
            for barrier in barriers:
                closed = price_barrier(make(strike), option, barrier_type, barrier)
                simulated, stderr = monte_carlo_knockout(
                    strike, barrier, is_down=is_down, is_call=option is OptionType.CALL,
                    paths=150_000, steps=300,
                )
                tolerance = max(4.0 * stderr, 0.02)
                assert closed == pytest.approx(simulated, abs=tolerance), (
                    f"{barrier_type.value} {option.value} X={strike} H={barrier}: "
                    f"closed={closed:.4f} mc={simulated:.4f}+-{stderr:.4f}"
                )
