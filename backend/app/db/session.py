from __future__ import annotations

from collections.abc import AsyncIterator
import functools

from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from app.core.config import get_settings


@functools.lru_cache(maxsize=1)
def get_engine() -> AsyncEngine:
    """Create and cache the async PostgreSQL engine."""
    settings = get_settings()
    return create_async_engine(
        settings.async_database_url,
        pool_size=settings.db_pool_size,
        max_overflow=settings.db_max_overflow,
        pool_pre_ping=True,
        # Disable asyncpg statement cache for Supabase PgBouncer pooler compatibility.
        connect_args={"statement_cache_size": 0},
    )


@functools.lru_cache(maxsize=1)
def get_session_factory() -> async_sessionmaker[AsyncSession]:
    """Create and cache the async session factory."""
    return async_sessionmaker(
        bind=get_engine(),
        class_=AsyncSession,
        expire_on_commit=False,
    )


async def get_db() -> AsyncIterator[AsyncSession]:
    """Yield an async database session per request."""
    session_factory = get_session_factory()
    async with session_factory() as session:
        yield session
