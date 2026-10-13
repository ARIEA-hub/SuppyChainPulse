"""Value-at-Risk and Expected Shortfall (spec §3.5, 99% confidence).

Spec §3.5 asks for "maximum exposure loss at a 99% confidence interval". Two estimators are
provided because they answer the question with different fidelity:

* `parametric_var` — closed-form delta-normal. Fast, and correct only while the exposure is
  approximately **linear** in the risk factors.
* `monte_carlo_var` — simulates correlated factors and revalues the whole position per scenario.
  Required once barrier options are in the book: their payoff is discontinuous at the barrier, so
  a normal approximation understates exactly the tail the hedge was bought to cover.

Expected Shortfall accompanies every result. VaR reports a threshold and says nothing about what
lies beyond it; ES averages the losses past that threshold, which is the number that matters when
a knock-out barrier has just extinguished the protection.

These are model estimates under lognormal factor dynamics with constant volatility and
correlation. They are inputs to a hedging decision, not a guarantee of worst-case loss.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from statistics import NormalDist
from typing import Literal

import numpy as np

TRADING_DAYS_PER_YEAR = 252
_NORMAL = NormalDist()

VarMethod = Literal["parametric", "monte_carlo", "historical"]


@dataclass(frozen=True, slots=True)
class RiskFactor:
    """A lognormal risk factor — an FX rate or a commodity price.

    Attributes:
        name: Key used to address this factor in simulation output and revaluation.
        spot: Current level.
        volatility: Annualised lognormal volatility.
        drift: Annualised real-world drift. Left at 0 for risk measurement, where a
            zero-drift assumption over short horizons is the conservative convention.
    """

    name: str
    spot: float
    volatility: float
    drift: float = 0.0

    def __post_init__(self) -> None:
        if self.spot <= 0:
            raise ValueError(f"risk factor {self.name}: spot must be > 0")
        if self.volatility < 0:
            raise ValueError(f"risk factor {self.name}: volatility must be >= 0")


@dataclass(frozen=True, slots=True)
class FactorPaths:
    """Simulated outcomes for one factor.

    ``running_min``/``running_max`` are what barrier monitoring needs: whether a knock-out
    triggered at any point in the horizon, not merely where the factor finished.
    """

    name: str
    terminal: np.ndarray
    running_min: np.ndarray
    running_max: np.ndarray


@dataclass(slots=True)
class VarResult:
    """A risk measurement at one confidence level and horizon."""

    confidence: float
    horizon_days: int
    #: Loss threshold, reported positive. A VaR of 1,200 means "a loss worse than 1,200 occurs
    #: with probability 1 - confidence".
    value_at_risk: float
    #: Mean loss conditional on breaching the VaR threshold, reported positive.
    expected_shortfall: float
    mean_pnl: float
    method: VarMethod
    simulations: int | None = None
    #: Monte Carlo sampling error of the Expected Shortfall estimate.
    expected_shortfall_stderr: float | None = None
    #: Per-scenario P&L quantiles, for charting the loss distribution.
    percentiles: dict[str, float] = field(default_factory=dict)


def _horizon_years(horizon_days: int) -> float:
    if horizon_days <= 0:
        raise ValueError("horizon_days must be > 0")
    return horizon_days / TRADING_DAYS_PER_YEAR


def _validate_confidence(confidence: float) -> None:
    if not 0.0 < confidence < 1.0:
        raise ValueError("confidence must lie strictly between 0 and 1")


def parametric_var(
    exposure_value: float,
    volatility: float,
    horizon_days: int,
    confidence: float = 0.99,
) -> VarResult:
    """Delta-normal VaR and ES for a linear exposure.

    Args:
        exposure_value: Currency value exposed to the factor.
        volatility: Annualised volatility of that factor.
        horizon_days: Risk horizon in trading days.
        confidence: Confidence level; the spec's default is 0.99.

    Only valid while the position's value moves roughly linearly with the factor. With options in
    the book, use `monte_carlo_var`.

    .. warning::
       **This will not equal `monte_carlo_var` at long horizons, and which one is conservative
       depends on the direction of the exposure.** Delta-normal treats returns as *normal* and is
       symmetric: ``VaR = z * sigma * sqrt(T) * value``. `monte_carlo_var` simulates *lognormal*
       factors, whose distribution is skewed — bounded at -100% on the downside, unbounded on the
       upside. So the comparison flips with the side the loss sits on:

       =================  ==============================  ==============================
       ``sigma*sqrt(T)``  long position (loses if down)   cost exposure (loses if up)
       =================  ==============================  ==============================
       0.013 (1 day)      0.99x delta-normal              1.01x delta-normal
       0.100 (1 qtr)      0.91x delta-normal              1.10x delta-normal
       0.200 (1 yr)       0.83x delta-normal              1.21x delta-normal
       =================  ==============================  ==============================

       A procurement book is a **cost** exposure: it loses when the currency or commodity *rises*.
       On that side delta-normal **understates** the loss, by ~21% at a one-year horizon and 20%
       volatility. Do not treat it as a conservative bound for a buyer — prefer `monte_carlo_var`
       for horizons beyond a few weeks, and for any book containing options.
    """
    _validate_confidence(confidence)
    scaled_volatility = volatility * np.sqrt(_horizon_years(horizon_days))
    sigma = abs(exposure_value) * scaled_volatility
    z = _NORMAL.inv_cdf(confidence)
    # ES of a normal loss distribution: sigma * phi(z) / (1 - confidence).
    density = float(np.exp(-0.5 * z * z) / np.sqrt(2.0 * np.pi))
    return VarResult(
        confidence=confidence,
        horizon_days=horizon_days,
        value_at_risk=z * sigma,
        expected_shortfall=sigma * density / (1.0 - confidence),
        mean_pnl=0.0,
        method="parametric",
    )


def simulate_factor_paths(
    factors: Sequence[RiskFactor],
    horizon_days: int,
    *,
    correlation: np.ndarray | None = None,
    simulations: int = 50_000,
    steps: int = 0,
    seed: int | None = None,
) -> dict[str, FactorPaths]:
    """Simulate correlated lognormal factors over the horizon.

    Args:
        factors: Factors to simulate.
        horizon_days: Horizon in trading days.
        correlation: Factor correlation matrix; identity when omitted.
        simulations: Number of scenarios.
        steps: Intermediate monitoring points. ``0`` (the default) jumps straight to the horizon,
            which is enough for linear positions; set it to `horizon_days` to monitor barriers
            daily, so ``running_min``/``running_max`` reflect the real knock-out condition.
        seed: Seed for reproducibility.

    Returns:
        A `FactorPaths` per factor, keyed by name.
    """
    if simulations <= 0:
        raise ValueError("simulations must be > 0")
    count = len(factors)
    if count == 0:
        return {}

    total_years = _horizon_years(horizon_days)
    step_count = max(1, steps)
    dt = total_years / step_count

    if correlation is None:
        correlation = np.eye(count)
    correlation = np.asarray(correlation, dtype=float)
    if correlation.shape != (count, count):
        raise ValueError(f"correlation must be {count}x{count}, got {correlation.shape}")
    # Nudge the diagonal so a matrix that is only marginally non-PSD (a common result of
    # estimating correlations from unequal histories) still factorises.
    cholesky = np.linalg.cholesky(correlation + np.eye(count) * 1e-12)

    rng = np.random.default_rng(seed)
    spots = np.array([f.spot for f in factors])
    vols = np.array([f.volatility for f in factors])
    drifts = np.array([f.drift for f in factors])

    log_spot = np.tile(np.log(spots)[:, None], (1, simulations))
    running_min = log_spot.copy()
    running_max = log_spot.copy()
    increment = (drifts - 0.5 * vols**2)[:, None] * dt

    for _ in range(step_count):
        shocks = cholesky @ rng.standard_normal((count, simulations))
        log_spot = log_spot + increment + (vols[:, None] * np.sqrt(dt)) * shocks
        np.minimum(running_min, log_spot, out=running_min)
        np.maximum(running_max, log_spot, out=running_max)

    return {
        factor.name: FactorPaths(
            name=factor.name,
            terminal=np.exp(log_spot[index]),
            running_min=np.exp(running_min[index]),
            running_max=np.exp(running_max[index]),
        )
        for index, factor in enumerate(factors)
    }


def var_from_pnl(
    pnl: np.ndarray,
    confidence: float = 0.99,
    *,
    horizon_days: int = 1,
    method: VarMethod = "monte_carlo",
) -> VarResult:
    """Summarise a P&L sample into VaR and ES.

    `pnl` is signed profit per scenario; losses are negative. Both outputs are returned positive.
    """
    _validate_confidence(confidence)
    if pnl.size == 0:
        raise ValueError("pnl sample is empty")

    threshold = float(np.quantile(pnl, 1.0 - confidence))
    tail = pnl[pnl <= threshold]
    # Guard the degenerate case where the quantile sits on a spike of identical values.
    expected_shortfall = float(tail.mean()) if tail.size else threshold
    stderr = float(tail.std(ddof=1) / np.sqrt(tail.size)) if tail.size > 1 else None

    return VarResult(
        confidence=confidence,
        horizon_days=horizon_days,
        value_at_risk=-threshold,
        expected_shortfall=-expected_shortfall,
        mean_pnl=float(pnl.mean()),
        method=method,
        simulations=int(pnl.size),
        expected_shortfall_stderr=stderr,
        percentiles={
            "p1": float(np.quantile(pnl, 0.01)),
            "p5": float(np.quantile(pnl, 0.05)),
            "p50": float(np.quantile(pnl, 0.50)),
            "p95": float(np.quantile(pnl, 0.95)),
            "p99": float(np.quantile(pnl, 0.99)),
        },
    )


def monte_carlo_var(
    factors: Sequence[RiskFactor],
    revalue: Callable[[Mapping[str, FactorPaths]], np.ndarray],
    horizon_days: int,
    *,
    correlation: np.ndarray | None = None,
    confidence: float = 0.99,
    simulations: int = 50_000,
    steps: int = 0,
    seed: int | None = None,
) -> VarResult:
    """Full-revaluation Monte Carlo VaR.

    Args:
        factors: Risk factors driving the position.
        revalue: Vectorised P&L function. Receives the simulated paths keyed by factor name and
            returns one signed P&L per scenario. Vectorised because a per-scenario Python call
            makes 50k simulations unworkably slow.
        horizon_days: Risk horizon in trading days.
        correlation: Factor correlation matrix.
        confidence: Confidence level.
        simulations: Scenario count.
        steps: Monitoring points; set to `horizon_days` when the position contains barriers.
        seed: Seed for reproducibility.
    """
    paths = simulate_factor_paths(
        factors,
        horizon_days,
        correlation=correlation,
        simulations=simulations,
        steps=steps,
        seed=seed,
    )
    pnl = np.asarray(revalue(paths), dtype=float)
    if pnl.shape != (simulations,):
        raise ValueError(f"revalue must return one P&L per scenario; expected {(simulations,)}, got {pnl.shape}")
    return var_from_pnl(pnl, confidence, horizon_days=horizon_days, method="monte_carlo")


def historical_var(
    returns: np.ndarray,
    exposure_value: float,
    confidence: float = 0.99,
    *,
    horizon_days: int = 1,
) -> VarResult:
    """VaR and ES from an empirical return sample, making no distributional assumption."""
    return var_from_pnl(
        np.asarray(returns, dtype=float) * exposure_value,
        confidence,
        horizon_days=horizon_days,
        method="historical",
    )
