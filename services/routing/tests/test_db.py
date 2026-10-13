"""Integration tests against a live Postgres carrying the Phase 1 schema.

Skipped unless ``ROUTING_TEST_DATABASE_URL`` is set. As with the TypeScript suite, the database
name must contain "test": these tests write to `trade_nodes` and `trade_lanes`.

    docker compose up -d
    ROUTING_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/supplychainpulse_test \
        .venv/Scripts/python -m pytest tests/test_db.py
"""

from __future__ import annotations

import os
from collections.abc import AsyncIterator

import asyncpg
import pytest
import pytest_asyncio

from app.config import Settings
from app.db import TradeNetworkRepository
from app.domain.graph import build_trade_graph
from app.domain.models import CostBasis
from app.domain.yen import k_shortest_routes

DATABASE_URL = os.environ.get("ROUTING_TEST_DATABASE_URL")

# asyncio_mode = "auto" in pyproject handles the async tests; no explicit marker needed.
pytestmark = pytest.mark.skipif(not DATABASE_URL, reason="ROUTING_TEST_DATABASE_URL is not set")

# Prefixed so the fixture can clean up exactly its own rows and nothing else.
PREFIX = "pytest-routing"

SEED_NODES = [
    ("11111111-1111-4111-8111-111111111111", f"{PREFIX} Mumbai", "IND", "origin_supplier", []),
    ("22222222-2222-4222-8222-222222222222", f"{PREFIX} Monterrey", "MEX", "ftz_hub", ["USMCA_Eligible"]),
    ("33333333-3333-4333-8333-333333333333", f"{PREFIX} Houston", "USA", "destination", ["BABA_Compliant"]),
]
SEED_LANES = [
    ("aaaaaaaa-1111-4111-8111-111111111111", SEED_NODES[0][0], SEED_NODES[2][0], 8.0, 32, 0.25, 0.0, False),
    ("aaaaaaaa-2222-4222-8222-222222222222", SEED_NODES[0][0], SEED_NODES[1][0], 7.0, 28, 0.0, 6.0, True),
    ("aaaaaaaa-3333-4333-8333-333333333333", SEED_NODES[1][0], SEED_NODES[2][0], 2.0, 3, 0.0, 0.0, False),
]


def _assert_disposable(url: str) -> None:
    name = url.rsplit("/", 1)[-1].split("?")[0]
    if "test" not in name.lower():
        raise RuntimeError(f'refusing to write to database "{name}": its name must contain "test"')


@pytest_asyncio.fixture
async def seeded_db() -> AsyncIterator[TradeNetworkRepository]:
    """Insert a small network, yield a repository, then remove exactly what was inserted."""
    assert DATABASE_URL is not None
    _assert_disposable(DATABASE_URL)

    connection = await asyncpg.connect(DATABASE_URL)
    try:
        await connection.execute(
            "DELETE FROM trade_lanes WHERE id::text = ANY($1::text[])", [lane[0] for lane in SEED_LANES]
        )
        await connection.execute(
            "DELETE FROM trade_nodes WHERE node_name LIKE $1", f"{PREFIX}%"
        )
        await connection.executemany(
            """INSERT INTO trade_nodes (id, node_name, country_code, facility_type, compliance_attributes)
               VALUES ($1::uuid, $2, $3, $4, $5)""",
            SEED_NODES,
        )
        await connection.executemany(
            """INSERT INTO trade_lanes (id, origin_node_id, destination_node_id, freight_cost_per_unit,
                                        transit_days, tariff_rate, processing_cost_per_unit,
                                        hs_code_transformation)
               VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8)""",
            SEED_LANES,
        )
    finally:
        await connection.close()

    repository = await TradeNetworkRepository.connect(Settings(DATABASE_URL=DATABASE_URL))  # type: ignore[call-arg]
    try:
        yield repository
    finally:
        await repository.close()
        cleanup = await asyncpg.connect(DATABASE_URL)
        try:
            await cleanup.execute(
                "DELETE FROM trade_lanes WHERE id::text = ANY($1::text[])", [lane[0] for lane in SEED_LANES]
            )
            await cleanup.execute("DELETE FROM trade_nodes WHERE node_name LIKE $1", f"{PREFIX}%")
        finally:
            await cleanup.close()


class TestRepository:
    async def test_ping(self, seeded_db: TradeNetworkRepository) -> None:
        assert await seeded_db.ping() is True

    async def test_loads_nodes_and_lanes_in_the_shape_the_graph_builder_expects(
        self, seeded_db: TradeNetworkRepository
    ) -> None:
        nodes, lanes = await seeded_db.load_network()
        seeded = [node for node in nodes if node["node_name"].startswith(PREFIX)]

        assert len(seeded) == 3
        monterrey = next(node for node in seeded if "Monterrey" in node["node_name"])
        assert monterrey["facility_type"] == "ftz_hub"
        assert monterrey["compliance_attributes"] == ["USMCA_Eligible"]

        seeded_lanes = [lane for lane in lanes if lane["id"] in {row[0] for row in SEED_LANES}]
        assert len(seeded_lanes) == 3
        transformation = next(lane for lane in seeded_lanes if lane["hs_code_transformation"])
        assert transformation["processing_cost_per_unit"] == pytest.approx(6.0)
        assert isinstance(transformation["transit_days"], int)

    async def test_the_loaded_network_prices_the_arbitrage_correctly(
        self, seeded_db: TradeNetworkRepository
    ) -> None:
        """End to end: Postgres rows -> graph -> the same numbers the inline fixtures produce."""
        nodes, lanes = await seeded_db.load_network()
        graph = build_trade_graph(nodes, lanes, CostBasis(declared_value_origin=100.0))

        result = k_shortest_routes(graph, SEED_NODES[0][0], SEED_NODES[2][0], k=2)

        assert result.optimality == "proven"
        best = result.routes[0]
        assert best.node_names == (f"{PREFIX} Mumbai", f"{PREFIX} Monterrey", f"{PREFIX} Houston")
        assert best.landed_cost_per_unit == pytest.approx(115.0)
        assert best.legs[1].duty_base == pytest.approx(106.0)
        assert result.routes[1].landed_cost_per_unit == pytest.approx(133.0)

    async def test_country_filter_keeps_the_graph_self_consistent(
        self, seeded_db: TradeNetworkRepository
    ) -> None:
        """Filtering must not return a lane whose endpoint was filtered out."""
        nodes, lanes = await seeded_db.load_network(country_codes=["IND", "USA"])
        node_ids = {node["id"] for node in nodes}

        assert all(
            lane["origin_node_id"] in node_ids and lane["destination_node_id"] in node_ids for lane in lanes
        )
        assert not any("Monterrey" in node["node_name"] for node in nodes)

    async def test_numeric_columns_arrive_as_floats_not_decimals(
        self, seeded_db: TradeNetworkRepository
    ) -> None:
        """NUMERIC would otherwise come back as Decimal and break the float maths downstream."""
        _, lanes = await seeded_db.load_network()
        lane = next(lane for lane in lanes if lane["id"] == SEED_LANES[0][0])

        assert isinstance(lane["freight_cost_per_unit"], float)
        assert isinstance(lane["tariff_rate"], float)
        assert lane["tariff_rate"] == pytest.approx(0.25)


class TestSettingsDsn:
    def test_strips_a_sqlalchemy_style_driver_suffix(self) -> None:
        settings = Settings(DATABASE_URL="postgresql+asyncpg://u:p@h:5432/db")  # type: ignore[call-arg]

        assert settings.database_url == "postgresql://u:p@h:5432/db"

    def test_leaves_a_plain_dsn_untouched(self) -> None:
        settings = Settings(DATABASE_URL="postgres://u:p@h:5432/db")  # type: ignore[call-arg]

        assert settings.database_url == "postgres://u:p@h:5432/db"
        assert settings.database_configured is True
