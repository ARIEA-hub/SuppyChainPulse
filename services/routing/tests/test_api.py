"""HTTP contract tests for the FastAPI surface.

Every request here carries its network inline, so the suite exercises the real endpoints without
a database. The database path is covered by `test_db.py` against a live Postgres.
"""

from __future__ import annotations

from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.main import app


@pytest.fixture
def client() -> TestClient:
    # The context manager runs lifespan, which is where the (absent) DB pool would be opened.
    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture
def graph_payload() -> dict[str, Any]:
    return {
        "nodes": [
            {"id": "IN", "node_name": "Mumbai Works", "country_code": "IND", "facility_type": "origin_supplier"},
            {"id": "MX", "node_name": "Monterrey FTZ", "country_code": "MEX", "facility_type": "ftz_hub",
             "compliance_attributes": ["USMCA_Eligible", "BABA_Compliant"]},
            {"id": "AE", "node_name": "Jebel Ali FTZ", "country_code": "ARE", "facility_type": "ftz_hub"},
            {"id": "US", "node_name": "Houston", "country_code": "USA", "facility_type": "destination",
             "compliance_attributes": ["BABA_Compliant"]},
        ],
        "lanes": [
            {"id": "L-direct-sea", "origin_node_id": "IN", "destination_node_id": "US",
             "freight_cost_per_unit": 8.0, "transit_days": 32, "tariff_rate": 0.25, "mode": "sea"},
            {"id": "L-direct-air", "origin_node_id": "IN", "destination_node_id": "US",
             "freight_cost_per_unit": 40.0, "transit_days": 5, "tariff_rate": 0.25, "mode": "air"},
            {"id": "L-in-mx", "origin_node_id": "IN", "destination_node_id": "MX",
             "freight_cost_per_unit": 7.0, "transit_days": 28, "tariff_rate": 0.0,
             "processing_cost_per_unit": 6.0, "hs_code_transformation": True},
            {"id": "L-mx-us", "origin_node_id": "MX", "destination_node_id": "US",
             "freight_cost_per_unit": 2.0, "transit_days": 3, "tariff_rate": 0.0},
            {"id": "L-in-ae", "origin_node_id": "IN", "destination_node_id": "AE",
             "freight_cost_per_unit": 3.0, "transit_days": 9, "tariff_rate": 0.0,
             "processing_cost_per_unit": 1.5},
            {"id": "L-ae-us", "origin_node_id": "AE", "destination_node_id": "US",
             "freight_cost_per_unit": 9.0, "transit_days": 24, "tariff_rate": 0.035},
        ],
    }


@pytest.fixture
def arbitrage_body(graph_payload: dict[str, Any]) -> dict[str, Any]:
    return {
        "graph": graph_payload,
        "origin_node_id": "IN",
        "destination_node_id": "US",
        "basis": {"declared_value_origin": 100.0},
        "units": 10_000,
        "k": 4,
    }


class TestHealth:
    def test_reports_ok_without_a_database(self, client: TestClient) -> None:
        response = client.get("/health")

        assert response.status_code == 200
        assert response.json()["status"] == "ok"
        assert response.json()["database"] in {"not_configured", "connected"}


class TestOpenApi:
    def test_documents_every_endpoint(self, client: TestClient) -> None:
        schema = client.get("/openapi.json").json()

        assert schema["openapi"].startswith("3.")
        for path in ("/routes/arbitrage", "/routes/hedge", "/routes/qubo", "/analysis/bottlenecks", "/health"):
            assert path in schema["paths"]

    def test_fields_carry_descriptions_for_integrators(self, client: TestClient) -> None:
        schema = client.get("/openapi.json").json()
        lane = schema["components"]["schemas"]["TradeLanePayload"]["properties"]

        assert "description" in lane["hs_code_transformation"]
        assert "description" in lane["tariff_rate"]


class TestArbitrageEndpoint:
    def test_ranks_the_transformation_route_first(self, client: TestClient, arbitrage_body: dict[str, Any]) -> None:
        body = client.post("/routes/arbitrage", json=arbitrage_body).json()

        assert body["baseline"]["landed_cost_per_unit"] == pytest.approx(133.0)
        best = body["options"][0]
        assert best["route"]["node_names"] == ["Mumbai Works", "Monterrey FTZ", "Houston"]
        assert best["route"]["landed_cost_per_unit"] == pytest.approx(115.0)
        assert best["savings_total"] == pytest.approx(180_000.0)
        assert body["search"]["optimality"] == "proven"

    def test_exposes_the_duty_base_accumulating_along_the_route(
        self, client: TestClient, arbitrage_body: dict[str, Any]
    ) -> None:
        body = client.post("/routes/arbitrage", json=arbitrage_body).json()
        legs = body["options"][0]["route"]["legs"]

        assert legs[0]["duty_deferred"] is True
        assert legs[1]["duty_base"] == pytest.approx(106.0)  # 100 + 6 of processing

    def test_flags_the_unsubstantiated_origin_claim(self, client: TestClient, arbitrage_body: dict[str, Any]) -> None:
        body = client.post("/routes/arbitrage", json=arbitrage_body).json()
        uae = next(o for o in body["options"] if "Jebel Ali FTZ" in o["route"]["node_names"])

        assert uae["route"]["requires_review"] is True
        assert "unsubstantiated_origin_claim" in uae["route"]["compliance_flags"]
        assert body["options"][body["best_option_index"]]["route"]["requires_review"] is False

    def test_applies_a_transit_constraint(self, client: TestClient, arbitrage_body: dict[str, Any]) -> None:
        arbitrage_body["constraints"] = {"max_transit_days": 7}

        body = client.post("/routes/arbitrage", json=arbitrage_body).json()

        assert [o["route"]["lane_ids"] for o in body["options"]] == [["L-direct-air"]]
        assert body["search"]["rejected"]["lead_time_exceeded"] >= 1

    def test_rejects_a_route_claiming_origin_when_asked_to(
        self, client: TestClient, arbitrage_body: dict[str, Any]
    ) -> None:
        arbitrage_body["constraints"] = {"reject_unsubstantiated_origin": True}

        body = client.post("/routes/arbitrage", json=arbitrage_body).json()

        assert all("Jebel Ali FTZ" not in o["route"]["node_names"] for o in body["options"])

    def test_requires_a_database_when_no_graph_is_supplied(
        self, client: TestClient, arbitrage_body: dict[str, Any]
    ) -> None:
        del arbitrage_body["graph"]

        response = client.post("/routes/arbitrage", json=arbitrage_body)

        assert response.status_code == 503
        assert "graph" in response.json()["detail"]

    def test_404_for_an_unknown_node(self, client: TestClient, arbitrage_body: dict[str, Any]) -> None:
        arbitrage_body["origin_node_id"] = "NOWHERE"

        response = client.post("/routes/arbitrage", json=arbitrage_body)

        assert response.status_code == 404
        assert "NOWHERE" in response.json()["detail"]

    @pytest.mark.parametrize(
        "mutation",
        [
            {"units": 0},
            {"k": 0},
            {"k": 99},
            {"basis": {"declared_value_origin": -5.0}},
            {"destination_node_id": "IN"},
        ],
    )
    def test_422_for_invalid_input(
        self, client: TestClient, arbitrage_body: dict[str, Any], mutation: dict[str, Any]
    ) -> None:
        arbitrage_body.update(mutation)

        assert client.post("/routes/arbitrage", json=arbitrage_body).status_code == 422


class TestHedgeEndpoint:
    @staticmethod
    def _body(arbitrage_body: dict[str, Any], **overrides: Any) -> dict[str, Any]:
        body = dict(arbitrage_body)
        body.update(
            {
                "route_index": 0,
                "horizon_days": 60,
                "simulations": 20_000,
                "revenue_total": 2_000_000.0,
                "fx": {
                    "pair": "INR/USD", "notional_foreign": 1_000_000.0, "spot": 0.012,
                    "strike": 0.0125, "volatility": 0.09, "domestic_rate": 0.045, "foreign_rate": 0.065,
                },
            }
        )
        body.update(overrides)
        return body

    def test_returns_cost_margin_and_risk(self, client: TestClient, arbitrage_body: dict[str, Any]) -> None:
        body = client.post("/routes/hedge", json=self._body(arbitrage_body)).json()

        assert body["physical_landed_cost"] == pytest.approx(1_150_000.0)
        assert body["fx_premium"] > 0
        assert body["net_landed_cost"] == pytest.approx(body["physical_landed_cost"] + body["fx_premium"])
        assert body["protection_is_capped"] is True
        assert body["locked_margin_pct"] is not None
        assert body["hedged_risk"]["value_at_risk"] < body["unhedged_risk"]["value_at_risk"]
        assert body["hedged_risk"]["confidence"] == 0.99

    def test_knock_out_reports_an_unbounded_worst_case(
        self, client: TestClient, arbitrage_body: dict[str, Any]
    ) -> None:
        payload = self._body(arbitrage_body)
        payload["fx"].update({"barrier_type": "up_and_out", "barrier": 0.014})

        body = client.post("/routes/hedge", json=payload).json()

        assert body["protection_is_capped"] is False
        assert body["worst_case_landed_cost"] is None
        assert body["locked_margin_pct"] is None
        assert any("knock-out" in warning for warning in body["warnings"])

    def test_commodity_hedge_is_sized_and_basis_risk_reported(
        self, client: TestClient, arbitrage_body: dict[str, Any]
    ) -> None:
        payload = self._body(
            arbitrage_body,
            commodity={
                "commodity": "copper", "quantity": 510.0, "spot_price": 9_000.0, "volatility": 0.28,
                "futures_symbol": "HG", "futures_price": 9_050.0, "contract_size": 25.0,
                "futures_volatility": 0.30, "correlation": 0.85,
            },
        )

        body = client.post("/routes/hedge", json=payload).json()

        assert body["commodity_hedge"]["contracts"] > 0
        assert body["commodity_hedge"]["residual_quantity"] != 0
        assert any("Basis risk" in warning for warning in body["warnings"])

    def test_barrier_type_without_a_level_is_rejected(
        self, client: TestClient, arbitrage_body: dict[str, Any]
    ) -> None:
        payload = self._body(arbitrage_body)
        payload["fx"]["barrier_type"] = "up_and_out"

        assert client.post("/routes/hedge", json=payload).status_code == 422

    def test_route_index_out_of_range(self, client: TestClient, arbitrage_body: dict[str, Any]) -> None:
        response = client.post("/routes/hedge", json=self._body(arbitrage_body, route_index=99))

        assert response.status_code == 422
        assert "out of range" in response.json()["detail"]

    def test_works_without_any_hedge(self, client: TestClient, arbitrage_body: dict[str, Any]) -> None:
        payload = self._body(arbitrage_body)
        del payload["fx"]

        body = client.post("/routes/hedge", json=payload).json()

        assert body["fx_premium"] == 0.0
        assert body["hedged_risk"] is None
        assert body["unhedged_margin_pct"] is not None


class TestQuboEndpoint:
    def test_solves_to_the_same_route_as_the_search(self, client: TestClient, arbitrage_body: dict[str, Any]) -> None:
        payload = {
            "graph": arbitrage_body["graph"],
            "origin_node_id": "IN",
            "destination_node_id": "US",
            "basis": {"declared_value_origin": 100.0},
        }

        body = client.post("/routes/qubo", json=payload).json()

        assert body["variables"] == 6
        assert body["is_valid_path"] is True
        assert body["node_sequence"] == ["IN", "MX", "US"]
        assert sorted(body["selected_lane_ids"]) == ["L-in-mx", "L-mx-us"]
        assert body["method"] == "exhaustive"

    def test_can_return_the_matrix_without_solving(
        self, client: TestClient, arbitrage_body: dict[str, Any]
    ) -> None:
        payload = {
            "graph": arbitrage_body["graph"],
            "origin_node_id": "IN",
            "destination_node_id": "US",
            "basis": {"declared_value_origin": 100.0},
            "solve": False,
            "include_matrix": True,
        }

        body = client.post("/routes/qubo", json=payload).json()

        assert body["assignment"] is None
        assert len(body["matrix"]) == 6
        assert len(body["matrix"][0]) == 6


class TestBottleneckEndpoint:
    def test_reports_hops_chains_and_chokepoints(self, client: TestClient, arbitrage_body: dict[str, Any]) -> None:
        payload = {
            "graph": arbitrage_body["graph"],
            "origin_node_id": "IN",
            "destination_node_id": "US",
            "basis": {"declared_value_origin": 100.0},
            "required_node_attributes": ["BABA_Compliant"],
        }

        body = client.post("/analysis/bottlenecks", json=payload).json()

        assert body["min_hop_count"] == 1
        assert body["min_hop_paths"] == [["IN", "US"]]
        assert body["bottleneck_node_ids"] == []  # three independent corridors exist
        assert ["IN", "MX", "US"] in body["compliance_chains"]
        assert all("AE" not in chain for chain in body["compliance_chains"])
