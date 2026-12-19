from __future__ import annotations

import asyncio
import base64
from collections.abc import AsyncIterator
import json
import logging
import os
from pathlib import Path
import sys
from typing import Any
from urllib.parse import parse_qs, urlparse

from cryptography.fernet import Fernet
from fastapi.testclient import TestClient
import httpx
import jwt
from pydantic import ValidationError
import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

# Ensure project root is importable regardless of pytest invocation path.
PROJECT_ROOT = str(Path(__file__).resolve().parents[1])
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

TEST_FERNET_KEY = Fernet.generate_key().decode("utf-8")
TEST_JWT_SECRET = "test-jwt-secret-key-at-least-32-bytes-long"
TEST_EXT_REDIRECT = "https://gigpcnianepfkkeohokfdbcgeggmdgnk.chromiumapp.org/"
TEST_DEV_EXT_REDIRECT = "https://dodmlbiplecabpodpggagoeaigpklgpf.chromiumapp.org/"
TEST_PROD_REDIRECT = (
    "https://leetreviseb.mohamedasifs.tech/accounts/github/login/callback/"
)

os.environ.setdefault("APP_ENV", "development")
os.environ.setdefault("DATABASE_URL", "postgresql://postgres:postgres@localhost:5432/test_db")
os.environ.setdefault("JWT_SECRET_KEY", TEST_JWT_SECRET)
os.environ.setdefault("TOKEN_ENCRYPTION_KEY", TEST_FERNET_KEY)
os.environ.setdefault("GITHUB_CLIENT_ID", "test-github-client-id")
os.environ.setdefault("GITHUB_CLIENT_SECRET", "test-github-client-secret")
os.environ.setdefault(
    "GITHUB_REDIRECT_URI",
    "http://localhost:8000/accounts/github/login/callback/",
)
os.environ.setdefault("EXTENSION_REDIRECT_URL", TEST_EXT_REDIRECT)
os.environ.setdefault(
    "CORS_ALLOWED_ORIGINS",
    "chrome-extension://gigpcnianepfkkeohokfdbcgeggmdgnk",
)

from app.api.routes import get_http_client  # noqa: E402
from app.core.config import Settings, get_settings  # noqa: E402
from app.db.base import Base  # noqa: E402
from app.db.models import RefreshToken, SyncedSubmission, User  # noqa: E402
from app.db.session import get_db  # noqa: E402
from app.main import create_app  # noqa: E402


def _make_test_settings(app_env: str = "development") -> Settings:
    """Create isolated test settings decoupled from any local .env file."""
    if app_env == "production":
        return Settings(
            _env_file=None,
            app_env="production",
            database_url="postgresql://postgres:postgres@localhost:5432/test_db",
            jwt_secret_key=TEST_JWT_SECRET,
            token_encryption_key=TEST_FERNET_KEY,
            github_client_id="test-github-client-id",
            github_client_secret="test-github-client-secret",
            github_redirect_uri=TEST_PROD_REDIRECT,
            extension_redirect_url=TEST_EXT_REDIRECT,
            cors_allowed_origins=["chrome-extension://gigpcnianepfkkeohokfdbcgeggmdgnk"],
        )
    return Settings(
        _env_file=None,
        app_env="development",
        database_url="postgresql://postgres:postgres@localhost:5432/test_db",
        jwt_secret_key=TEST_JWT_SECRET,
        token_encryption_key=TEST_FERNET_KEY,
        github_client_id="test-github-client-id",
        github_client_secret="test-github-client-secret",
        github_redirect_uri="http://localhost:8000/accounts/github/login/callback/",
        extension_redirect_url=f"{TEST_EXT_REDIRECT},{TEST_DEV_EXT_REDIRECT}",
        cors_allowed_origins=[
            "chrome-extension://gigpcnianepfkkeohokfdbcgeggmdgnk",
            "chrome-extension://dodmlbiplecabpodpggagoeaigpklgpf",
        ],
    )


def _setup_test_app(
    tmp_path: Path,
    handler: Any,
    app_env: str = "development",
) -> tuple[TestClient, async_sessionmaker[AsyncSession]]:
    """Build a TestClient backed by an isolated SQLite async DB and mock httpx."""
    tmp_path.mkdir(parents=True, exist_ok=True)
    db_file = tmp_path / "test.db"
    engine = create_async_engine(f"sqlite+aiosqlite:///{db_file}")
    session_factory = async_sessionmaker(
        bind=engine,
        class_=AsyncSession,
        expire_on_commit=False,
    )

    async def _init_tables() -> None:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)

    asyncio.run(_init_tables())

    test_settings = _make_test_settings(app_env=app_env)
    mock_client = httpx.AsyncClient(transport=httpx.MockTransport(handler))

    app = create_app(settings=test_settings)

    async def _override_db() -> AsyncIterator[AsyncSession]:
        async with session_factory() as session:
            yield session

    app.dependency_overrides[get_db] = _override_db
    app.dependency_overrides[get_settings] = lambda: test_settings
    app.dependency_overrides[get_http_client] = lambda: mock_client

    return TestClient(app), session_factory


def _login_test_user(client: TestClient) -> str:
    """Complete mocked GitHub OAuth login and return an access JWT."""
    login_resp = client.get("/accounts/github/login/", follow_redirects=False)
    state = parse_qs(urlparse(login_resp.headers["location"]).query)["state"][0]
    cb_resp = client.get(
        "/accounts/github/login/callback/",
        params={"code": "oauth-ok", "state": state},
        follow_redirects=False,
    )
    return parse_qs(urlparse(cb_resp.headers["location"]).query)["access"][0]


def test_settings_fail_closed_when_secrets_missing() -> None:
    """Missing secrets or non-Postgres URLs must fail closed regardless of APP_ENV."""
    with pytest.raises(ValidationError):
        Settings(
            _env_file=None,
            app_env="development",
            database_url="sqlite:///local.db",
            jwt_secret_key=TEST_JWT_SECRET,
            token_encryption_key=TEST_FERNET_KEY,
            github_client_id="id",
            github_client_secret="secret",
            github_redirect_uri="http://localhost:8000/accounts/github/login/callback/",
            extension_redirect_url=TEST_EXT_REDIRECT,
            cors_allowed_origins="chrome-extension://gigpcnianepfkkeohokfdbcgeggmdgnk",
        )

    with pytest.raises(ValidationError):
        Settings(
            _env_file=None,
            app_env="development",
            database_url="postgresql://postgres:postgres@localhost:5432/test_db",
            jwt_secret_key="",
            token_encryption_key=TEST_FERNET_KEY,
            github_client_id="id",
            github_client_secret="secret",
            github_redirect_uri="http://localhost:8000/accounts/github/login/callback/",
            extension_redirect_url=TEST_EXT_REDIRECT,
            cors_allowed_origins="chrome-extension://gigpcnianepfkkeohokfdbcgeggmdgnk",
        )

    valid = _make_test_settings()
    assert valid.async_database_url.startswith("postgresql+asyncpg://")
    assert valid.alembic_database_url.startswith("postgresql+psycopg://")


def test_github_oauth_flow_persists_encrypted_user_and_rotates_refresh_tokens(
    tmp_path: Path,
) -> None:
    """Verify /accounts/github/login/, callback DB storage, and /verify/ token rotation."""

    def handler(request: httpx.Request) -> httpx.Response:
        if str(request.url) == "https://github.com/login/oauth/access_token":
            return httpx.Response(200, json={"access_token": "gho_secret_token_123"})
        if str(request.url) == "https://api.github.com/user":
            return httpx.Response(
                200,
                json={
                    "id": 999111,
                    "login": "asif-dev",
                    "avatar_url": "https://avatars.example.com/u/999111",
                },
            )
        raise AssertionError(f"Unexpected HTTP call: {request.method} {request.url}")

    client, session_factory = _setup_test_app(tmp_path, handler)

    login_resp = client.get("/accounts/github/login/", follow_redirects=False)
    assert login_resp.status_code == 302
    gh_url = urlparse(login_resp.headers["location"])
    assert gh_url.netloc == "github.com"
    gh_params = parse_qs(gh_url.query)
    assert gh_params["scope"] == ["repo read:user"]
    state = gh_params["state"][0]

    bad_cb = client.get(
        "/accounts/github/login/callback/",
        params={"code": "abc", "state": "tampered.state.token"},
        follow_redirects=False,
    )
    assert bad_cb.status_code == 302
    assert "error=InvalidOAuthState" in bad_cb.headers["location"]

    cb_resp = client.get(
        "/accounts/github/login/callback/",
        params={"code": "valid-oauth-code", "state": state},
        follow_redirects=False,
    )
    assert cb_resp.status_code == 302
    redirect_url = cb_resp.headers["location"]
    assert redirect_url.startswith(TEST_EXT_REDIRECT)
    tokens = parse_qs(urlparse(redirect_url).query)
    access_jwt = tokens["access"][0]
    refresh_jwt = tokens["refresh"][0]

    decoded_access = jwt.decode(access_jwt, TEST_JWT_SECRET, algorithms=["HS256"])
    assert "exp" in decoded_access
    assert decoded_access["type"] == "access"

    async def _check_db() -> None:
        async with session_factory() as session:
            user = await session.scalar(select(User).where(User.github_id == 999111))
            assert user is not None
            assert user.github_username == "asif-dev"
            assert user.github_access_token_encrypted != "gho_secret_token_123"
            token_rows = (await session.scalars(select(RefreshToken))).all()
            assert len(token_rows) == 1
            assert token_rows[0].revoked is False

    asyncio.run(_check_db())

    refresh_resp = client.post("/verify/", json={"refresh": refresh_jwt})
    assert refresh_resp.status_code == 200
    rotated = refresh_resp.json()
    assert rotated["access"]
    assert rotated["refresh"] != refresh_jwt

    replay_resp = client.post("/verify/", json={"refresh": refresh_jwt})
    assert replay_resp.status_code == 401

    # Verify allowlisted dev extension redirect_uri propagates through state and logout revokes.
    bad_redirect = client.get(
        "/accounts/github/login/",
        params={"redirect_uri": "https://evil.example.com/"},
        follow_redirects=False,
    )
    assert bad_redirect.status_code == 400

    dev_login = client.get(
        "/accounts/github/login/",
        params={"redirect_uri": TEST_DEV_EXT_REDIRECT},
        follow_redirects=False,
    )
    assert dev_login.status_code == 302
    dev_state = parse_qs(urlparse(dev_login.headers["location"]).query)["state"][0]
    dev_cb = client.get(
        "/accounts/github/login/callback/",
        params={"code": "valid-dev-code", "state": dev_state},
        follow_redirects=False,
    )
    assert dev_cb.status_code == 302
    assert dev_cb.headers["location"].startswith(TEST_DEV_EXT_REDIRECT)
    dev_refresh = parse_qs(urlparse(dev_cb.headers["location"]).query)["refresh"][0]

    logout_resp = client.post("/accounts/logout/", json={"refresh": dev_refresh})
    assert logout_resp.status_code == 200
    assert logout_resp.json() == {"ok": True}

    revoked_verify = client.post("/verify/", json={"refresh": dev_refresh})
    assert revoked_verify.status_code == 401


def test_repo_profile_and_error_distinction(tmp_path: Path) -> None:
    """Verify /repo and /profile handle valid payloads, GraphQL errors, and timeouts."""
    profile_mode = "ok"

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url == "https://github.com/login/oauth/access_token":
            return httpx.Response(200, json={"access_token": "gho_token_abc"})
        if url == "https://api.github.com/user":
            return httpx.Response(200, json={"id": 42, "login": "coder", "avatar_url": None})
        if url.startswith("https://api.github.com/user/repos"):
            return httpx.Response(
                200,
                json=[{"full_name": "coder/dsa-notes"}, {"full_name": "coder/leetcode"}],
            )
        if url == "https://leetcode.com/graphql/":
            if profile_mode == "network_timeout":
                raise httpx.ReadTimeout("LeetCode timed out", request=request)
            if profile_mode == "graphql_error":
                return httpx.Response(200, json={"errors": [{"message": "Rate limited"}]})
            body = json.loads(request.content.decode("utf-8"))
            if "user {" in body["query"]:
                username = None if profile_mode == "expired" else "lc_coder"
                return httpx.Response(200, json={"data": {"user": {"username": username}}})
            return httpx.Response(
                200,
                json={
                    "data": {
                        "matchedUser": {
                            "username": "lc_coder",
                            "profile": {
                                "countryName": "India",
                                "userAvatar": "https://lc.example.com/avatar.png",
                                "ranking": 1234,
                            },
                            "submitStats": {
                                "acSubmissionNum": [
                                    {"difficulty": "All", "count": 10, "submissions": 15},
                                    {"difficulty": "Easy", "count": 5, "submissions": 7},
                                    {"difficulty": "Medium", "count": 4, "submissions": 6},
                                    {"difficulty": "Hard", "count": 1, "submissions": 2},
                                ]
                            },
                        }
                    }
                },
            )
        raise AssertionError(f"Unexpected HTTP call: {request.method} {url}")

    client, _ = _setup_test_app(tmp_path, handler)
    assert client.get("/repo").status_code == 401

    access_jwt = _login_test_user(client)
    auth_headers = {"Authorization": f"Bearer {access_jwt}"}

    repo_resp = client.get("/repo", headers=auth_headers)
    assert repo_resp.status_code == 200
    assert repo_resp.json() == {
        "list": ["coder/dsa-notes", "coder/leetcode"],
        "selected_repo": None,
    }

    bad_select = client.put(
        "/repo/selected",
        headers=auth_headers,
        json={"repo_path": "../invalid-repo"},
    )
    assert bad_select.status_code == 400

    select_resp = client.put(
        "/repo/selected",
        headers=auth_headers,
        json={"repo_path": "coder/leetcode"},
    )
    assert select_resp.status_code == 200
    assert select_resp.json() == {"selected_repo": "coder/leetcode"}
    assert client.get("/repo", headers=auth_headers).json()["selected_repo"] == "coder/leetcode"

    profile_resp = client.post(
        "/profile",
        json={"status_code": False, "cookies": "lc-sess", "csrf_token": "lc-csrf"},
    )
    assert profile_resp.status_code == 200
    profile_json = profile_resp.json()
    assert profile_json["usernmae"] == "lc_coder"
    assert profile_json["status"] is True
    assert len(profile_json["submission"]) == 3

    profile_mode = "expired"
    assert client.post("/profile", json={"cookies": "x", "csrf_token": "y"}).status_code == 401

    profile_mode = "graphql_error"
    assert client.post("/profile", json={"cookies": "x", "csrf_token": "y"}).status_code == 502

    profile_mode = "network_timeout"
    assert client.post("/profile", json={"cookies": "x", "csrf_token": "y"}).status_code == 502


def test_datas_large_string_id_idempotency_retry_and_sanitized_logs(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Verify large IDs, idempotency, conflict, transient failure retry, and clean logs."""
    uploaded_calls: list[tuple[str, dict[str, Any]]] = []
    fail_github_put = False
    existing_sha: str | None = None

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url == "https://github.com/login/oauth/access_token":
            return httpx.Response(200, json={"access_token": "gho_super_secret_token"})
        if url == "https://api.github.com/user":
            return httpx.Response(200, json={"id": 88, "login": "upd", "avatar_url": None})
        if url == "https://api.github.com/repos/upd/lc":
            return httpx.Response(200, json={"default_branch": "master"})
        if "/contents/" in url and request.method == "GET":
            if existing_sha is None:
                return httpx.Response(404, json={"message": "Not Found"})
            return httpx.Response(200, json={"sha": existing_sha})
        if "/contents/" in url and request.method == "PUT":
            if fail_github_put:
                raise httpx.ConnectError("Temporary GitHub outage", request=request)
            payload = json.loads(request.content.decode("utf-8"))
            uploaded_calls.append((url, payload))
            return httpx.Response(201, json={"content": {"path": "ok"}})
        raise AssertionError(f"Unexpected HTTP call: {request.method} {url}")

    caplog.set_level(logging.INFO, logger="leetrevise")
    client, session_factory = _setup_test_app(tmp_path, handler)
    access_jwt = _login_test_user(client)
    auth_headers = {"Authorization": f"Bearer {access_jwt}"}

    # Step 1: Invalid non-digit submission_id fails validation cleanly.
    bad_id_resp = client.post(
        "/datas",
        headers=auth_headers,
        json={
            "submission_id": "runcode_123",
            "repo_path": "upd/lc",
            "question_frontend_id": "1",
            "title": "Two Sum",
            "lang": "cpp",
            "code": "class Solution {};",
        },
    )
    assert bad_id_resp.status_code == 422

    assert client.get("/submissions/latest").status_code == 401
    assert client.get("/submissions/latest", headers=auth_headers).json() == {
        "submission": None,
    }

    # Step 2: Large submission_id (> INT32_MAX) uploads readme + code on 'master'.
    large_id = "2218539676"
    first_resp = client.post(
        "/datas",
        headers=auth_headers,
        json={
            "submission_id": large_id,
            "repo_path": "upd/lc",
            "question_frontend_id": "1",
            "title": "Two Sum",
            "lang": "cpp",
            "runtime_display": "4 ms",
            "memory_display": "18.2 MB",
            "runtime_percentile": None,
            "code": "class Solution {};",
            "content": "<p>Find indices</p>",
        },
    )
    assert first_resp.status_code == 200
    assert first_resp.json() == {
        "status": "uploaded",
        "submission_id": large_id,
        "message": "success",
    }
    assert len(uploaded_calls) == 2
    assert uploaded_calls[0][0].endswith("/contents/0001-Two%20Sum/readme.md")
    assert uploaded_calls[1][0].endswith("/contents/0001-Two%20Sum/code.cpp")
    assert uploaded_calls[1][1]["branch"] == "master"
    assert (
        base64.b64decode(uploaded_calls[1][1]["content"]).decode("utf-8")
        == "class Solution {};"
    )

    # Step 3: Duplicate request for the same submission_id is idempotent (0 GitHub calls).
    dup_resp = client.post(
        "/datas",
        headers=auth_headers,
        json={
            "submission_id": large_id,
            "repo_path": "upd/lc",
            "question_frontend_id": "1",
            "title": "Two Sum",
            "lang": "cpp",
            "code": "class Solution {};",
        },
    )
    assert dup_resp.status_code == 200
    assert dup_resp.json()["status"] == "duplicate"
    assert len(uploaded_calls) == 2

    # Step 4: Pre-existing in_progress claim returns 409 Conflict without calling GitHub.
    in_flight_id = "9999999999"

    async def _seed_in_progress() -> None:
        async with session_factory() as session:
            user = await session.scalar(select(User))
            assert user is not None
            session.add(
                SyncedSubmission(
                    user_id=user.id,
                    submission_id=in_flight_id,
                    repo_path="upd/lc",
                    status="in_progress",
                )
            )
            await session.commit()

    asyncio.run(_seed_in_progress())
    conflict_resp = client.post(
        "/datas",
        headers=auth_headers,
        json={
            "submission_id": in_flight_id,
            "repo_path": "upd/lc",
            "question_frontend_id": "20",
            "title": "Valid Parentheses",
            "lang": "python3",
            "code": "def isValid(s): return True",
        },
    )
    assert conflict_resp.status_code == 409
    assert len(uploaded_calls) == 2

    # Step 5: Transient GitHub failure returns 502 and releases DB claim so retry works.
    retry_id = "2218539999"
    existing_sha = "existing-blob-sha-123"
    fail_github_put = True
    failed_resp = client.post(
        "/datas",
        headers=auth_headers,
        json={
            "submission_id": retry_id,
            "repo_path": "upd/lc",
            "question_frontend_id": "20",
            "title": "Valid Parentheses",
            "lang": "python3",
            "runtime_display": "0 ms",
            "memory_display": "16 MB",
            "runtime_percentile": 98.4,
            "code": "def isValid(s): return True",
            "content": "<p>Brackets</p>",
        },
    )
    assert failed_resp.status_code == 502

    fail_github_put = False
    retry_resp = client.post(
        "/datas",
        headers=auth_headers,
        json={
            "submission_id": retry_id,
            "repo_path": "upd/lc",
            "question_frontend_id": "20",
            "title": "Valid Parentheses",
            "lang": "python3",
            "runtime_display": "0 ms",
            "memory_display": "16 MB",
            "runtime_percentile": 98.4,
            "code": "def isValid(s): return True",
            "content": "<p>Brackets</p>",
        },
    )
    assert retry_resp.status_code == 200
    assert retry_resp.json()["status"] == "uploaded"
    assert uploaded_calls[-1][1]["sha"] == "existing-blob-sha-123"
    assert "beating 98% in speed" in uploaded_calls[-1][1]["message"]

    # Step 6: Structured logs contain submission IDs & outcomes, never tokens or code.
    combined_logs = "\n".join(rec.getMessage() for rec in caplog.records)
    assert large_id in combined_logs
    assert '"upload_result": "uploaded"' in combined_logs
    assert '"upload_result": "duplicate"' in combined_logs
    assert '"upload_result": "failed"' in combined_logs
    assert "gho_super_secret_token" not in combined_logs
    assert access_jwt not in combined_logs
    assert "class Solution" not in combined_logs

    # Step 7: Latest + history endpoints return rich persisted metadata (ignoring in_progress).
    latest_resp = client.get("/submissions/latest", headers=auth_headers)
    assert latest_resp.status_code == 200
    latest_sub = latest_resp.json()["submission"]
    assert latest_sub["submission_id"] == retry_id
    assert latest_sub["title"] == "Valid Parentheses"
    assert latest_sub["question_frontend_id"] == "20"
    assert latest_sub["lang"] == "python3"
    assert latest_sub["runtime_display"] == "0 ms"
    assert latest_sub["memory_display"] == "16 MB"
    assert latest_sub["runtime_percentile"] == 98.4
    assert latest_sub["repo_path"] == "upd/lc"
    assert latest_sub["synced_at"]

    history_resp = client.get("/submissions?limit=10", headers=auth_headers)
    assert history_resp.status_code == 200
    history_json = history_resp.json()
    assert history_json["selected_repo"] == "upd/lc"
    ids = [item["submission_id"] for item in history_json["submissions"]]
    assert ids == [retry_id, large_id]
    assert in_flight_id not in ids


def test_production_env_disables_docs_validates_urls_and_configures_logger(
    tmp_path: Path,
) -> None:
    """Verify APP_ENV=production enforces HTTPS/CORS rules and hides OpenAPI docs."""
    with pytest.raises(ValidationError):
        Settings(
            _env_file=None,
            app_env="production",
            database_url="postgresql://postgres:postgres@localhost:5432/test_db",
            jwt_secret_key=TEST_JWT_SECRET,
            token_encryption_key=TEST_FERNET_KEY,
            github_client_id="id",
            github_client_secret="secret",
            github_redirect_uri="http://localhost:8000/accounts/github/login/callback/",
            extension_redirect_url="https://gigpcnianepfkkeohokfdbcgeggmdgnk.chromiumapp.org/",
            cors_allowed_origins="chrome-extension://gigpcnianepfkkeohokfdbcgeggmdgnk",
        )

    with pytest.raises(ValidationError):
        Settings(
            _env_file=None,
            app_env="production",
            database_url="postgresql://postgres:postgres@localhost:5432/test_db",
            jwt_secret_key=TEST_JWT_SECRET,
            token_encryption_key=TEST_FERNET_KEY,
            github_client_id="id",
            github_client_secret="secret",
            github_redirect_uri=TEST_PROD_REDIRECT,
            extension_redirect_url=TEST_EXT_REDIRECT,
            cors_allowed_origins="*",
        )

    dev_client, _ = _setup_test_app(
        tmp_path / "dev",
        lambda req: httpx.Response(404),
        app_env="development",
    )
    assert dev_client.get("/docs").status_code == 200
    assert dev_client.get("/openapi.json").status_code == 200

    prod_client, _ = _setup_test_app(
        tmp_path / "prod",
        lambda req: httpx.Response(404),
        app_env="production",
    )
    assert prod_client.get("/docs").status_code == 404
    assert prod_client.get("/redoc").status_code == 404
    assert prod_client.get("/openapi.json").status_code == 404
    assert logging.getLogger("leetrevise").level == logging.INFO
