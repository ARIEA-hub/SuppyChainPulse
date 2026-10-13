"""Service configuration, read from the environment (spec §9)."""

from __future__ import annotations

from functools import lru_cache

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Runtime settings. Shares `DATABASE_URL` with the Next.js app and the BullMQ workers."""

    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    database_url: str | None = Field(default=None, alias="DATABASE_URL")
    db_pool_min: int = Field(default=1, alias="ROUTING_DB_POOL_MIN", ge=0)
    db_pool_max: int = Field(default=5, alias="ROUTING_DB_POOL_MAX", ge=1)

    #: Enumeration budgets for the route search; see `domain.yen`.
    max_node_sequences: int = Field(default=2_000, alias="ROUTING_MAX_NODE_SEQUENCES", ge=1)
    max_lane_combinations: int = Field(default=512, alias="ROUTING_MAX_LANE_COMBINATIONS", ge=1)

    #: Default Monte Carlo scenario count for VaR.
    var_simulations: int = Field(default=50_000, alias="ROUTING_VAR_SIMULATIONS", ge=1_000, le=1_000_000)
    #: Seed for reproducible risk numbers. Set to None for fresh randomness per request.
    var_seed: int | None = Field(default=42, alias="ROUTING_VAR_SEED")

    @field_validator("database_url")
    @classmethod
    def _normalise_dsn(cls, value: str | None) -> str | None:
        """asyncpg rejects the ``postgresql+driver://`` form some ORMs emit."""
        if value and "+" in value.split("://", 1)[0]:
            scheme, rest = value.split("://", 1)
            return f"{scheme.split('+', 1)[0]}://{rest}"
        return value

    @property
    def database_configured(self) -> bool:
        return bool(self.database_url)


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()  # type: ignore[call-arg]
