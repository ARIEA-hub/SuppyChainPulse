"""VaR, Expected Shortfall, futures hedging and the combined hedge evaluation."""

from __future__ import annotations

import math
from statistics import NormalDist

import numpy as np
import pytest

from app.domain.graph import TradeGraph
from app.domain.yen import k_shortest_routes
from app.finance.barrier import BarrierType
from app.finance.black_scholes import OptionType
from app.finance.futures import (
    CommodityExposure,
    FuturesContract,
    build_hedge,
    hedged_cost_volatility,
    minimum_variance_hedge_ratio,
)
from app.finance.hedging import FxHedgeSpec, evaluate_hedge, price_fx_hedge
from app.finance.var import (
    TRADING_DAYS_PER_YEAR,
    RiskFactor,
    historical_var,
    monte_carlo_var,
    parametric_var,
    simulate_factor_paths,
    var_from_pnl,
)


class TestParametricVar:
    def test_uses_the_99th_percentile_z_score(self) -> None:
        result = parametric_var(1_000_000.0, volatility=0.20, horizon_days=252, confidence=0.99)

        assert result.value_at_risk == pytest.approx(2.3263 * 0.20 * 1_000_000, rel=1e-3)
        assert result.confidence == 0.99

    def test_scales_with_the_square_root_of_time(self) -> None:
        one_day = parametric_var(1_000_000.0, 0.2, 1).value_at_risk
        four_days = parametric_var(1_000_000.0, 0.2, 4).value_at_risk

        assert four_days == pytest.approx(2.0 * one_day, rel=1e-9)

    def test_expected_shortfall_exceeds_var(self) -> None:
        result = parametric_var(1_000_000.0, 0.2, 252)

        assert result.expected_shortfall > result.value_at_risk

    @pytest.mark.parametrize("confidence", [0.0, 1.0, -0.1, 1.5])
    def test_rejects_an_invalid_confidence(self, confidence: float) -> None:
        with pytest.raises(ValueError, match="confidence"):
            parametric_var(1000.0, 0.2, 10, confidence)

    def test_rejects_a_non_positive_horizon(self) -> None:
        with pytest.raises(ValueError, match="horizon_days"):
            parametric_var(1000.0, 0.2, 0)


class TestSimulation:
    def test_terminal_distribution_matches_the_lognormal_moments(self) -> None:
        factor = RiskFactor("fx", spot=100.0, volatility=0.2)
        paths = simulate_factor_paths([factor], horizon_days=252, simulations=200_000, seed=1)

        terminal = paths["fx"].terminal
        # Zero drift in log space => E[log S_T] = log S_0 - sigma^2 T / 2.
        assert float(np.log(terminal).mean()) == pytest.approx(math.log(100.0) - 0.02, abs=0.005)
        assert float(np.log(terminal).std()) == pytest.approx(0.2, abs=0.005)

    def test_running_extremes_bracket_the_terminal_value(self) -> None:
        paths = simulate_factor_paths(
            [RiskFactor("fx", 100.0, 0.3)], horizon_days=60, simulations=5_000, steps=60, seed=2
        )

        assert np.all(paths["fx"].running_min <= paths["fx"].terminal + 1e-9)
        assert np.all(paths["fx"].running_max >= paths["fx"].terminal - 1e-9)
        assert np.all(paths["fx"].running_min <= 100.0 + 1e-9)

    def test_correlation_is_reproduced(self) -> None:
        factors = [RiskFactor("a", 100.0, 0.25), RiskFactor("b", 50.0, 0.30)]
        matrix = np.array([[1.0, 0.7], [0.7, 1.0]])

        paths = simulate_factor_paths(factors, 252, correlation=matrix, simulations=100_000, seed=3)

        realised = np.corrcoef(np.log(paths["a"].terminal), np.log(paths["b"].terminal))[0, 1]
        assert realised == pytest.approx(0.7, abs=0.02)

    def test_seeded_runs_are_reproducible(self) -> None:
        first = simulate_factor_paths([RiskFactor("a", 100.0, 0.2)], 30, simulations=1_000, seed=11)
        second = simulate_factor_paths([RiskFactor("a", 100.0, 0.2)], 30, simulations=1_000, seed=11)

        assert np.array_equal(first["a"].terminal, second["a"].terminal)

    def test_rejects_a_mis_shaped_correlation_matrix(self) -> None:
        with pytest.raises(ValueError, match="correlation must be"):
            simulate_factor_paths(
                [RiskFactor("a", 1.0, 0.1), RiskFactor("b", 1.0, 0.1)],
                10, correlation=np.eye(3), simulations=10,
            )


class TestMonteCarloVar:
    def test_agrees_with_parametric_over_a_short_horizon(self) -> None:
        """Over one day the normal and lognormal conventions coincide, so agreement here
        validates the simulation machinery itself."""
        exposure = 1_000_000.0
        factor = RiskFactor("fx", spot=1.0, volatility=0.2)

        simulated = monte_carlo_var(
            [factor],
            lambda paths: exposure * (paths["fx"].terminal - 1.0),
            horizon_days=1,
            simulations=400_000,
            seed=5,
        )
        analytic = parametric_var(exposure, 0.2, 1)

        assert simulated.value_at_risk == pytest.approx(analytic.value_at_risk, rel=0.02)

    def test_diverges_from_parametric_over_a_long_horizon_by_the_known_factor(self) -> None:
        """Delta-normal assumes normal returns; the simulation is lognormal and floored at -100%.
        The gap is a convention difference, not an error, and delta-normal is the conservative one.
        Documented on `parametric_var`; pinned here so the two cannot silently drift apart."""
        exposure, volatility = 1_000_000.0, 0.2
        simulated = monte_carlo_var(
            [RiskFactor("fx", spot=1.0, volatility=volatility)],
            lambda paths: exposure * (paths["fx"].terminal - 1.0),
            horizon_days=252,
            simulations=400_000,
            seed=5,
        )
        analytic = parametric_var(exposure, volatility, 252)

        z = NormalDist().inv_cdf(0.99)
        expected_lognormal = exposure * (1.0 - math.exp(-0.5 * volatility**2 - z * volatility))

        assert simulated.value_at_risk == pytest.approx(expected_lognormal, rel=0.02)
        assert simulated.value_at_risk < analytic.value_at_risk
        assert simulated.value_at_risk / analytic.value_at_risk == pytest.approx(0.826, abs=0.02)

    def test_expected_shortfall_is_at_least_var(self) -> None:
        result = monte_carlo_var(
            [RiskFactor("fx", 1.0, 0.25)],
            lambda paths: 1_000.0 * (paths["fx"].terminal - 1.0),
            horizon_days=60,
            simulations=50_000,
            seed=6,
        )

        assert result.expected_shortfall >= result.value_at_risk
        assert result.expected_shortfall_stderr is not None
        assert result.simulations == 50_000

    def test_rejects_a_revalue_function_with_the_wrong_shape(self) -> None:
        with pytest.raises(ValueError, match="one P&L per scenario"):
            monte_carlo_var(
                [RiskFactor("fx", 1.0, 0.2)], lambda paths: np.zeros(5), horizon_days=10, simulations=100
            )

    def test_var_from_pnl_reports_losses_positive(self) -> None:
        result = var_from_pnl(np.linspace(-100.0, 100.0, 10_001), confidence=0.99)

        assert result.value_at_risk == pytest.approx(98.0, abs=0.5)
        assert result.mean_pnl == pytest.approx(0.0, abs=1e-9)
        assert result.percentiles["p50"] == pytest.approx(0.0, abs=0.05)

    def test_historical_var_makes_no_distributional_assumption(self) -> None:
        returns = np.array([-0.10, -0.05, -0.01, 0.0, 0.01, 0.02, 0.03, 0.04, 0.05, 0.20])

        result = historical_var(returns, exposure_value=1_000.0, confidence=0.9)

        assert result.method == "historical"
        assert result.value_at_risk > 0


class TestFuturesHedge:
    def test_minimum_variance_ratio_follows_the_volatility_ratio(self) -> None:
        exposure = CommodityExposure("copper", 500.0, 9_000.0, 0.28)
        contract = FuturesContract("HG", 9_050.0, 25.0, 0.35, correlation=0.9)

        assert minimum_variance_hedge_ratio(exposure, contract) == pytest.approx(0.9 * 0.28 / 0.35)

    def test_zero_volatility_futures_hedges_nothing(self) -> None:
        exposure = CommodityExposure("copper", 500.0, 9_000.0, 0.28)
        contract = FuturesContract("HG", 9_050.0, 25.0, 0.0)

        assert minimum_variance_hedge_ratio(exposure, contract) == 0.0

    def test_rounding_to_whole_contracts_leaves_a_reported_residual(self) -> None:
        exposure = CommodityExposure("copper", 510.0, 9_000.0, 0.3)
        contract = FuturesContract("HG", 9_000.0, 25.0, 0.3)  # ratio 1.0 -> 20.4 contracts

        hedge = build_hedge(exposure, contract)

        assert hedge.contracts == 20
        assert hedge.hedged_quantity == 500.0
        assert hedge.residual_quantity == pytest.approx(10.0)

    def test_pnl_is_linear_in_the_futures_move(self) -> None:
        exposure = CommodityExposure("copper", 500.0, 9_000.0, 0.3)
        contract = FuturesContract("HG", 9_000.0, 25.0, 0.3)
        hedge = build_hedge(exposure, contract)

        assert hedge.pnl(9_100.0) == pytest.approx(20 * 25 * 100.0)
        assert hedge.pnl(8_900.0) == pytest.approx(-20 * 25 * 100.0)

    def test_a_perfect_hedge_removes_nearly_all_volatility(self) -> None:
        exposure = CommodityExposure("copper", 500.0, 9_000.0, 0.3)
        perfect = FuturesContract("HG", 9_000.0, 25.0, 0.3, correlation=1.0)
        imperfect = FuturesContract("HG", 9_000.0, 25.0, 0.3, correlation=0.8)

        assert hedged_cost_volatility(exposure, build_hedge(exposure, perfect)) == pytest.approx(0.0, abs=1e-9)
        assert hedged_cost_volatility(exposure, build_hedge(exposure, imperfect)) > 0.0

    def test_rejects_an_out_of_range_correlation(self) -> None:
        with pytest.raises(ValueError, match="correlation"):
            FuturesContract("HG", 9_000.0, 25.0, 0.3, correlation=1.5)


class TestHedgeEvaluation:
    @staticmethod
    def _route(graph: TradeGraph):
        return k_shortest_routes(graph, "IN", "US", k=1).routes[0]

    @staticmethod
    def _fx(**overrides) -> FxHedgeSpec:
        params = {
            "pair": "INR/USD", "notional_foreign": 1_000_000.0, "spot": 0.012, "strike": 0.0125,
            "volatility": 0.09, "domestic_rate": 0.045, "foreign_rate": 0.065,
        }
        params.update(overrides)
        return FxHedgeSpec(**params)  # type: ignore[arg-type]

    def test_hedging_reduces_value_at_risk(self, spec_graph: TradeGraph) -> None:
        evaluation = evaluate_hedge(
            self._route(spec_graph), units=10_000, fx=self._fx(), horizon_days=60,
            simulations=40_000, seed=17,
        )

        assert evaluation.hedged_risk is not None and evaluation.unhedged_risk is not None
        assert evaluation.hedged_risk.value_at_risk < evaluation.unhedged_risk.value_at_risk
        assert evaluation.fx_premium > 0

    def test_net_landed_cost_is_physical_plus_premium(self, spec_graph: TradeGraph) -> None:
        route = self._route(spec_graph)
        evaluation = evaluate_hedge(
            route, units=10_000, fx=self._fx(), horizon_days=60, simulations=5_000, seed=1
        )

        assert evaluation.physical_landed_cost == pytest.approx(route.landed_cost_per_unit * 10_000)
        assert evaluation.net_landed_cost == pytest.approx(
            evaluation.physical_landed_cost + evaluation.fx_premium
        )

    def test_a_vanilla_call_caps_the_worst_case_and_locks_a_margin(self, spec_graph: TradeGraph) -> None:
        evaluation = evaluate_hedge(
            self._route(spec_graph), units=10_000, fx=self._fx(), horizon_days=60,
            revenue_total=2_000_000.0, simulations=5_000, seed=1,
        )

        assert evaluation.protection_is_capped is True
        assert evaluation.worst_case_landed_cost is not None
        assert evaluation.locked_margin_pct is not None
        # The locked margin is the conservative one: it assumes the cap is reached.
        assert evaluation.locked_margin_pct < evaluation.unhedged_margin_pct

    def test_a_knock_out_leaves_the_tail_open_and_says_so(self, spec_graph: TradeGraph) -> None:
        evaluation = evaluate_hedge(
            self._route(spec_graph),
            units=10_000,
            fx=self._fx(barrier_type=BarrierType.UP_AND_OUT, barrier=0.014),
            horizon_days=60,
            revenue_total=2_000_000.0,
            simulations=20_000,
            seed=4,
        )

        assert evaluation.protection_is_capped is False
        assert evaluation.worst_case_landed_cost is None
        assert evaluation.locked_margin_pct is None
        assert any("knock-out" in warning for warning in evaluation.warnings)

    def test_a_knock_out_is_cheaper_than_the_vanilla_it_replaces(self, spec_graph: TradeGraph) -> None:
        vanilla_value, _ = price_fx_hedge(self._fx(), horizon_days=60)
        knockout_value, _ = price_fx_hedge(
            self._fx(barrier_type=BarrierType.UP_AND_OUT, barrier=0.014), horizon_days=60
        )

        assert 0 < knockout_value < vanilla_value

    def test_a_knock_out_carries_more_tail_risk_than_the_vanilla(self, spec_graph: TradeGraph) -> None:
        """The cheaper hedge is cheaper because it fails in the scenarios that matter."""
        route = self._route(spec_graph)
        shared = {"units": 10_000, "horizon_days": 60, "simulations": 60_000, "seed": 9}

        vanilla = evaluate_hedge(route, fx=self._fx(), **shared)
        knockout = evaluate_hedge(
            route, fx=self._fx(barrier_type=BarrierType.UP_AND_OUT, barrier=0.014), **shared
        )

        assert vanilla.hedged_risk is not None and knockout.hedged_risk is not None
        assert knockout.hedged_risk.expected_shortfall > vanilla.hedged_risk.expected_shortfall

    def test_commodity_basis_risk_is_surfaced(self, spec_graph: TradeGraph) -> None:
        evaluation = evaluate_hedge(
            self._route(spec_graph),
            units=10_000,
            commodity=CommodityExposure("copper", 510.0, 9_000.0, 0.28),
            futures=FuturesContract("HG", 9_050.0, 25.0, 0.30, correlation=0.85),
            horizon_days=45,
            simulations=20_000,
            seed=8,
        )

        assert evaluation.commodity_hedge is not None
        assert evaluation.commodity_hedge.contracts > 0
        joined = " ".join(evaluation.warnings)
        assert "Basis risk" in joined
        assert "unhedged after rounding" in joined

    def test_the_horizon_defaults_to_the_route_transit_time(self, spec_graph: TradeGraph) -> None:
        route = self._route(spec_graph)  # 31 calendar days

        evaluation = evaluate_hedge(route, units=100, fx=self._fx(), simulations=2_000, seed=1)

        expected = max(1, round(route.total_transit_days * TRADING_DAYS_PER_YEAR / 365))
        assert evaluation.hedged_risk is not None
        assert evaluation.hedged_risk.horizon_days == expected

    def test_reports_the_delta_normal_comparison_alongside_the_simulation(self, spec_graph: TradeGraph) -> None:
        """Both conventions are surfaced because the dashboard shows them side by side.

        A procurement book is a *cost* exposure: it loses when the rate rises. Lognormal upside is
        fatter than normal, so the simulation comes in **above** delta-normal here — the opposite
        of a long position, and the reason delta-normal must not be sold as a conservative bound
        to a buyer. See the warning on `parametric_var`.
        """
        evaluation = evaluate_hedge(
            self._route(spec_graph), units=10_000, fx=self._fx(notional_foreign=95_833_333.0),
            horizon_days=60, simulations=40_000, seed=21,
        )

        assert evaluation.parametric_risk is not None and evaluation.unhedged_risk is not None
        assert evaluation.parametric_risk.method == "parametric"
        assert evaluation.parametric_risk.value_at_risk > 0
        assert evaluation.unhedged_risk.value_at_risk > evaluation.parametric_risk.value_at_risk

    def test_the_lognormal_gap_flips_sign_with_the_side_of_the_exposure(self) -> None:
        """Pins the direction in both cases, so the documented table cannot silently drift."""
        exposure, volatility, horizon = 1_000_000.0, 0.2, 252
        factor = RiskFactor("f", spot=1.0, volatility=volatility)
        analytic = parametric_var(exposure, volatility, horizon).value_at_risk

        long_position = monte_carlo_var(
            [factor], lambda p: exposure * (p["f"].terminal - 1.0), horizon,
            simulations=200_000, seed=31,
        ).value_at_risk
        cost_exposure = monte_carlo_var(
            [factor], lambda p: -exposure * (p["f"].terminal - 1.0), horizon,
            simulations=200_000, seed=31,
        ).value_at_risk

        assert long_position / analytic == pytest.approx(0.826, abs=0.03)
        assert cost_exposure / analytic == pytest.approx(1.206, abs=0.05)
        assert long_position < analytic < cost_exposure

    def test_no_hedge_means_no_risk_numbers(self, spec_graph: TradeGraph) -> None:
        evaluation = evaluate_hedge(self._route(spec_graph), units=100)

        assert evaluation.hedged_risk is None
        assert evaluation.fx_premium == 0.0
        assert evaluation.protection_is_capped is True

    def test_rejects_non_positive_units(self, spec_graph: TradeGraph) -> None:
        with pytest.raises(ValueError, match="units"):
            evaluate_hedge(self._route(spec_graph), units=0)

    def test_barrier_spec_requires_a_level(self) -> None:
        with pytest.raises(ValueError, match="barrier is required"):
            FxHedgeSpec(
                pair="INR/USD", notional_foreign=1.0, spot=0.012, strike=0.0125, volatility=0.09,
                domestic_rate=0.045, foreign_rate=0.065, barrier_type=BarrierType.UP_AND_OUT,
            )

    def test_put_protects_the_opposite_direction(self, spec_graph: TradeGraph) -> None:
        evaluation = evaluate_hedge(
            self._route(spec_graph),
            units=10_000,
            fx=self._fx(option_type=OptionType.PUT, strike=0.0115),
            horizon_days=60,
            simulations=5_000,
            seed=2,
        )

        assert evaluation.fx_premium > 0
        assert evaluation.protection_is_capped is True
