from __future__ import annotations

import functools
from typing import Annotated, Literal

from cryptography.fernet import Fernet
from pydantic import field_validator, model_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict
from sqlalchemy.engine import make_url


class Settings(BaseSettings):
    """Application settings loaded from environment variables with static defaults."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # Environment flags, secrets, and URLs (must come from environment / .env)
    app_env: Literal["development", "production"] = "development"
    database_url: str
    jwt_secret_key: str
    token_encryption_key: str
    github_client_id: str
    github_client_secret: str
    github_redirect_uri: str
    extension_redirect_url: str
    cors_allowed_origins: Annotated[list[str], NoDecode]

    # Static operational tuning defaults (kept in code, never in .env)
    access_token_expire_minutes: int = 30
    refresh_token_expire_days: int = 3650
    oauth_state_expire_minutes: int = 10
    http_timeout_seconds: float = 15.0
    db_pool_size: int = 5
    db_max_overflow: int = 5

    @field_validator(
        "jwt_secret_key",
        "github_client_id",
        "github_client_secret",
        "github_redirect_uri",
        "extension_redirect_url",
    )
    @classmethod
    def _require_non_empty(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Configuration value must not be empty.")
        return cleaned

    @field_validator("database_url")
    @classmethod
    def _validate_database_url(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("DATABASE_URL must not be empty.")
        parsed = make_url(cleaned)
        valid_drivers = {
            "postgresql",
            "postgresql+asyncpg",
            "postgresql+psycopg",
        }
        if parsed.drivername not in valid_drivers:
            raise ValueError(
                "DATABASE_URL must use 'postgresql://', 'postgresql+asyncpg://', "
                "or 'postgresql+psycopg://'."
            )
        if not parsed.host or not parsed.database:
            raise ValueError("DATABASE_URL must include host and database name.")
        return cleaned

    @field_validator("token_encryption_key")
    @classmethod
    def _validate_fernet_key(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("TOKEN_ENCRYPTION_KEY must not be empty.")
        Fernet(cleaned.encode("utf-8"))
        return cleaned

    @field_validator("cors_allowed_origins", mode="before")
    @classmethod
    def _parse_cors_origins(cls, value: str | list[str]) -> list[str]:
        if isinstance(value, str):
            origins = [item.strip() for item in value.split(",") if item.strip()]
        else:
            origins = [item.strip() for item in value if item.strip()]
        if not origins:
            raise ValueError("CORS_ALLOWED_ORIGINS must contain at least one origin.")
        return origins

    @model_validator(mode="after")
    def _validate_urls(self) -> Settings:
        """Validate redirect allowlist and enforce HTTPS/non-local URLs in production."""
        # Step 1: Parse comma-separated extension redirect allowlist and require >= 1 URL.
        redirects = self.extension_redirect_urls
        if not redirects:
            raise ValueError("EXTENSION_REDIRECT_URL must contain at least one URL.")
        for url in redirects:
            if not url.startswith(("https://", "http://")):
                raise ValueError(
                    "EXTENSION_REDIRECT_URL entries must start with http:// or https://."
                )

        # Step 2: Allow HTTP localhost callbacks only in development mode.
        if not self.is_production:
            return self

        # Step 3: Require HTTPS redirect URLs and explicit non-local CORS in production.
        # Why: Prevents shipping localhost callbacks or wildcard CORS under APP_ENV=production.
        if not self.github_redirect_uri.startswith("https://"):
            raise ValueError("GITHUB_REDIRECT_URI must use https:// in production.")
        for url in redirects:
            if not url.startswith("https://"):
                raise ValueError("EXTENSION_REDIRECT_URL entries must use https:// in production.")
        for origin in self.cors_allowed_origins:
            lowered = origin.lower()
            if origin == "*" or "localhost" in lowered or "127.0.0.1" in lowered:
                raise ValueError(
                    "CORS_ALLOWED_ORIGINS cannot use '*' or localhost in production."
                )
        return self

    @property
    def extension_redirect_urls(self) -> list[str]:
        """Return explicit allowlist of Chrome extension OAuth redirect URLs."""
        return [
            item.strip()
            for item in self.extension_redirect_url.split(",")
            if item.strip()
        ]

    @property
    def is_production(self) -> bool:
        """Return True when running with APP_ENV=production."""
        return self.app_env == "production"

    @property
    def async_database_url(self) -> str:
        """Return asyncpg SQLAlchemy URL for cross-platform async FastAPI routes."""
        parsed = make_url(self.database_url).set(drivername="postgresql+asyncpg")
        # Translate psycopg-style sslmode query param if present so asyncpg accepts it.
        if "sslmode" in parsed.query:
            query = dict(parsed.query)
            sslmode = query.pop("sslmode")
            if sslmode in {"require", "verify-ca", "verify-full"}:
                query["ssl"] = "require"
            parsed = parsed.set(query=query)
        return parsed.render_as_string(hide_password=False)

    @property
    def alembic_database_url(self) -> str:
        """Return synchronous psycopg3 SQLAlchemy URL for Alembic migrations."""
        parsed = make_url(self.database_url).set(drivername="postgresql+psycopg")
        return parsed.render_as_string(hide_password=False)


@functools.lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Return cached validated application settings."""
    return Settings()
