"""Postgres access for trade-network data (spec §6 `trade_nodes`, `trade_lanes`).

Read-only: this service optimises over the network the Node.js side owns. It never writes,
so no migrations live here.
"""

from __future__ import annotations

from typing import Any

import asyncpg

from .config import Settings

NODE_QUERY = """
    SELECT id::text,
           node_name,
           country_code,
           facility_type,
           COALESCE(compliance_attributes, ARRAY[]::text[]) AS compliance_attributes
      FROM trade_nodes
"""

LANE_QUERY = """
    SELECT id::text,
           origin_node_id::text,
           destination_node_id::text,
           freight_cost_per_unit::float8,
           transit_days,
           tariff_rate::float8,
           COALESCE(processing_cost_per_unit, 0)::float8 AS processing_cost_per_unit,
           COALESCE(hs_code_transformation, false) AS hs_code_transformation
      FROM trade_lanes
"""


class TradeNetworkRepository:
    """Loads the trade network. Holds an asyncpg pool for the process lifetime."""

    def __init__(self, pool: asyncpg.Pool) -> None:
        self._pool = pool

    @classmethod
    async def connect(cls, settings: Settings) -> TradeNetworkRepository:
        if not settings.database_url:
            raise RuntimeError("DATABASE_URL is not configured")
        pool = await asyncpg.create_pool(
            settings.database_url,
            min_size=settings.db_pool_min,
            max_size=settings.db_pool_max,
        )
        if pool is None:  # pragma: no cover - asyncpg returns None only on misconfiguration
            raise RuntimeError("failed to create a Postgres connection pool")
        return cls(pool)

    async def close(self) -> None:
        await self._pool.close()

    async def ping(self) -> bool:
        async with self._pool.acquire() as connection:
            return await connection.fetchval("SELECT 1") == 1

    async def load_network(
        self,
        *,
        country_codes: list[str] | None = None,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        """Return ``(nodes, lanes)`` as plain mappings for `graph.build_trade_graph`.

        Args:
            country_codes: Restrict to nodes in these countries. Lanes are then filtered to those
                with both endpoints inside the retained set, so the graph never references a node
                that was not loaded.
        """
        async with self._pool.acquire() as connection:
            if country_codes:
                node_rows = await connection.fetch(
                    f"{NODE_QUERY} WHERE country_code = ANY($1::text[])", country_codes
                )
            else:
                node_rows = await connection.fetch(NODE_QUERY)

            node_ids = [row["id"] for row in node_rows]
            lane_rows = await connection.fetch(
                f"{LANE_QUERY} WHERE origin_node_id::text = ANY($1::text[]) "
                f"AND destination_node_id::text = ANY($1::text[])",
                node_ids,
            )

        return [dict(row) for row in node_rows], [dict(row) for row in lane_rows]
