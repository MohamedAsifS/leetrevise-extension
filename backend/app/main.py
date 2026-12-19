from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
import logging
import sys

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
import httpx

from app.api.routes import router
from app.core.config import Settings, get_settings
from app.db.session import get_engine


def _configure_logging() -> None:
    """Configure structured INFO stdout logging for leetrevise application events."""
    app_logger = logging.getLogger("leetrevise")
    app_logger.setLevel(logging.INFO)
    if not app_logger.handlers:
        handler = logging.StreamHandler(sys.stdout)
        handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
        app_logger.addHandler(handler)


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    """Initialize shared async HTTP client and dispose DB pool cleanly on exit."""
    settings = get_settings()
    app.state.http_client = httpx.AsyncClient(
        timeout=httpx.Timeout(settings.http_timeout_seconds),
    )
    try:
        yield
    finally:
        await app.state.http_client.aclose()
        if get_engine.cache_info().currsize:
            await get_engine().dispose()


def create_app(settings: Settings | None = None) -> FastAPI:
    """Construct and configure the FastAPI application."""
    # Step 1: Ensure sanitized JSON sync logs emit cleanly under Uvicorn / CloudWatch.
    _configure_logging()
    resolved_settings = settings or get_settings()

    # Step 2: Expose interactive API docs only in development; disable in production.
    # Why: Prevents public schema/Swagger exposure behind Cloudflare Tunnel in production.
    docs_url = None if resolved_settings.is_production else "/docs"
    redoc_url = None if resolved_settings.is_production else "/redoc"
    openapi_url = None if resolved_settings.is_production else "/openapi.json"

    application = FastAPI(
        title="LeetRevise Backend",
        version="2.0.0",
        lifespan=lifespan,
        docs_url=docs_url,
        redoc_url=redoc_url,
        openapi_url=openapi_url,
    )
    application.add_middleware(
        CORSMiddleware,
        allow_origins=resolved_settings.cors_allowed_origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    application.include_router(router)
    return application


app = create_app()
