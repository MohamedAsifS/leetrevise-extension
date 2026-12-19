from __future__ import annotations

import json
import logging
import re
from typing import Any
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Security, status
from fastapi.responses import JSONResponse, RedirectResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
import httpx
from pydantic import BaseModel, field_validator
from sqlalchemy import delete, select, text, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings, get_settings
from app.core.security import (
    create_access_token,
    create_oauth_state,
    create_refresh_token,
    decode_jwt,
    decrypt_github_token,
    encrypt_github_token,
    verify_oauth_state,
)
from app.db.models import RefreshToken, SyncedSubmission, User
from app.db.session import get_db
from app.services.github_service import (
    build_authorize_url,
    exchange_code_for_token,
    fetch_github_user,
    list_user_repos,
    upload_solution,
    validate_repo_full_name,
)
from app.services.leetcode_service import (
    fetch_user_profile,
    prepare_accepted_submission,
)

logger = logging.getLogger("leetrevise")
router = APIRouter()
bearer_scheme = HTTPBearer(auto_error=False)
_SUBMISSION_ID_PATTERN = re.compile(r"^[0-9]+$")


class SelectedRepoRequest(BaseModel):
    """Request body for PUT /repo/selected."""

    repo_path: str


class RefreshRequest(BaseModel):
    """Request body for POST /verify/ token rotation."""

    refresh: str


class LogoutRequest(BaseModel):
    """Request body for POST /accounts/logout/ token revocation."""

    refresh: str | None = None


class ProfileRequest(BaseModel):
    """Request body sent by background.js to POST /profile."""

    status_code: bool | None = None
    cookies: str
    csrf_token: str
    repo_path: str | None = None


class SubmitRequest(BaseModel):
    """Intercepted Accepted submission payload sent by background.js to POST /datas."""

    submission_id: str
    repo_path: str
    question_frontend_id: str
    title: str
    lang: str
    runtime_display: str = "N/A"
    memory_display: str = "N/A"
    runtime_percentile: float | None = None
    code: str
    content: str = ""

    @field_validator("submission_id")
    @classmethod
    def _validate_submission_id(cls, value: str) -> str:
        cleaned = value.strip()
        if not _SUBMISSION_ID_PATTERN.match(cleaned):
            raise ValueError("submission_id must be a non-empty string of digits.")
        return cleaned


def _serialize_synced_submission(row: SyncedSubmission) -> dict[str, Any]:
    """Serialize a SyncedSubmission database row for popup display."""
    return {
        "submission_id": row.submission_id,
        "repo_path": row.repo_path,
        "status": row.status,
        "question_frontend_id": row.question_frontend_id,
        "title": row.title,
        "lang": row.lang,
        "runtime_display": row.runtime_display,
        "memory_display": row.memory_display,
        "runtime_percentile": row.runtime_percentile,
        "synced_at": row.updated_at.isoformat(),
    }


async def _fetch_uploaded_submissions(
    db: AsyncSession,
    user_id: int,
    limit: int,
) -> list[SyncedSubmission]:
    """Return the user's newest uploaded submissions ordered descending by update time."""
    rows = await db.scalars(
        select(SyncedSubmission)
        .where(
            SyncedSubmission.user_id == user_id,
            SyncedSubmission.status == "uploaded",
        )
        .order_by(SyncedSubmission.updated_at.desc(), SyncedSubmission.id.desc())
        .limit(limit)
    )
    return list(rows)


def _log_sync_event(
    event: str,
    submission_id: str,
    upload_result: str,
    **fields: Any,
) -> None:
    """Emit sanitized structured JSON logs containing no cookies, tokens, or source code."""
    record = {
        "event": event,
        "submission_id": submission_id,
        "upload_result": upload_result,
        **fields,
    }
    logger.info(json.dumps(record, sort_keys=True))


def get_http_client(request: Request) -> httpx.AsyncClient:
    """Return the shared async HTTP client initialized on app lifespan."""
    return request.app.state.http_client


async def get_current_user(
    credentials: HTTPAuthorizationCredentials | None = Security(bearer_scheme),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> User:
    """Authenticate Bearer access JWT and load the corresponding database user."""
    # Step 1: Ensure an Authorization Bearer token is present on the request.
    if credentials is None or not credentials.credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authorization header is required.",
        )

    # Step 2: Verify access JWT signature, expiration, and token type.
    payload = decode_jwt(
        credentials.credentials,
        expected_type="access",
        settings=settings,
    )
    try:
        user_id = int(payload["sub"])
    except (TypeError, ValueError) as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid user subject in token.",
        ) from exc

    # Step 3: Load the corresponding user record from PostgreSQL.
    user = await db.scalar(select(User).where(User.id == user_id))
    if user is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="User not found.",
        )
    return user


def _resolve_extension_redirect_url(
    redirect_uri: str | None,
    settings: Settings,
) -> str:
    """Validate and resolve a Chrome extension OAuth callback redirect URL."""
    # Step 1: Default to the first configured allowlisted URL when redirect_uri is omitted.
    allowed_urls = settings.extension_redirect_urls
    if not redirect_uri:
        return allowed_urls[0]

    # Step 2: Compare normalized URLs against explicit allowlist and fail closed otherwise.
    # Why: Prevents open-redirect abuse while allowing dev and release extension IDs.
    normalized_input = redirect_uri.strip().rstrip("/")
    for allowed in allowed_urls:
        if allowed.rstrip("/") == normalized_input:
            return allowed

    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail="Invalid extension redirect_uri.",
    )


def _extension_redirect(target_url: str, **params: str) -> RedirectResponse:
    """Build redirect back to a validated Chrome extension identity flow URL."""
    base = target_url.rstrip("?")
    return RedirectResponse(
        url=f"{base}?{urlencode(params)}",
        status_code=status.HTTP_302_FOUND,
    )


@router.get("/health")
async def health_check(db: AsyncSession = Depends(get_db)) -> dict[str, str]:
    """Verify application and PostgreSQL connectivity."""
    await db.execute(text("SELECT 1"))
    return {"status": "ok"}


@router.get("/accounts/github/login/")
async def github_login(
    redirect_uri: str | None = None,
    settings: Settings = Depends(get_settings),
) -> RedirectResponse:
    """Start GitHub OAuth flow with signed CSRF state bound to an allowlisted redirect URI."""
    target_redirect = _resolve_extension_redirect_url(redirect_uri, settings)
    state = create_oauth_state(settings, redirect_uri=target_redirect)
    return RedirectResponse(
        url=build_authorize_url(settings, state),
        status_code=status.HTTP_302_FOUND,
    )


@router.get("/accounts/github/login/callback/")
async def github_callback(
    code: str | None = None,
    state: str | None = None,
    error: str | None = None,
    db: AsyncSession = Depends(get_db),
    client: httpx.AsyncClient = Depends(get_http_client),
    settings: Settings = Depends(get_settings),
) -> RedirectResponse:
    """Handle GitHub OAuth callback, persist user + token, and redirect with JWTs."""
    # Step 1: Verify CSRF state and extract the allowlisted extension redirect URI.
    # Why: chrome.identity.launchWebAuthFlow requires callback to the caller extension ID.
    fallback_redirect = settings.extension_redirect_urls[0]
    if state:
        try:
            claims = verify_oauth_state(state, settings)
            target_redirect = _resolve_extension_redirect_url(
                claims.get("redirect_uri"),
                settings,
            )
        except HTTPException:
            return _extension_redirect(fallback_redirect, error="InvalidOAuthState")
    else:
        target_redirect = fallback_redirect

    if error:
        return _extension_redirect(target_redirect, error=error)
    if not code or not state:
        return _extension_redirect(target_redirect, error="MissingOAuthParams")

    # Step 2: Exchange OAuth code for GitHub access token and resolve GitHub user ID.
    # Why: Immutable GitHub ID prevents duplicate accounts if the user renames on GitHub.
    github_token = await exchange_code_for_token(client, settings, code)
    gh_user = await fetch_github_user(client, github_token)
    encrypted_token = encrypt_github_token(github_token, settings)

    # Step 3: Upsert the user record with the freshly encrypted GitHub token.
    # Why: Keeps GitHub credentials current on re-login without storing plaintext tokens.
    user = await db.scalar(select(User).where(User.github_id == gh_user["id"]))
    if user is None:
        user = User(
            github_id=gh_user["id"],
            github_username=gh_user["login"],
            github_avatar_url=gh_user["avatar_url"],
            github_access_token_encrypted=encrypted_token,
        )
        db.add(user)
        await db.flush()
    else:
        user.github_username = gh_user["login"]
        user.github_avatar_url = gh_user["avatar_url"]
        user.github_access_token_encrypted = encrypted_token

    # Step 4: Mint JWT pair and record the refresh token JTI in PostgreSQL.
    # Why: Enables server-side refresh rotation and revocation on POST /verify/.
    access_jwt = create_access_token(user.id, settings)
    refresh_jwt, refresh_jti, refresh_expires = create_refresh_token(user.id, settings)
    db.add(
        RefreshToken(
            user_id=user.id,
            jti=refresh_jti,
            revoked=False,
            expires_at=refresh_expires,
        )
    )
    await db.commit()

    return _extension_redirect(target_redirect, access=access_jwt, refresh=refresh_jwt)


@router.post("/accounts/logout/")
async def logout(
    body: LogoutRequest,
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, bool]:
    """Revoke the provided refresh token JTI on sign-out idempotently."""
    # Step 1: Decode valid refresh token claims without failing client sign-out if expired.
    if body.refresh:
        try:
            payload = decode_jwt(body.refresh, expected_type="refresh", settings=settings)
        except HTTPException:
            payload = {}
        jti = payload.get("jti")
        if jti:
            # Step 2: Revoke the stored refresh token row so it cannot rotate again.
            await db.execute(
                update(RefreshToken).where(RefreshToken.jti == jti).values(revoked=True)
            )
            await db.commit()
    return {"ok": True}


@router.post("/verify/")
async def refresh_tokens(
    body: RefreshRequest,
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, str]:
    """Rotate a valid refresh JWT and return a new access + refresh pair."""
    # Step 1: Validate refresh JWT signature, expiry, and token type.
    # Why: Rejects access tokens or forged payloads before querying PostgreSQL.
    payload = decode_jwt(body.refresh, expected_type="refresh", settings=settings)
    jti = payload.get("jti")
    if not jti:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Refresh token missing JTI.",
        )

    # Step 2: Verify the refresh JTI exists and has not already been rotated/revoked.
    # Why: Detects replay of old rotated refresh tokens and fails closed.
    token_row = await db.scalar(select(RefreshToken).where(RefreshToken.jti == jti))
    if token_row is None or token_row.revoked:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Refresh token is invalid or revoked.",
        )

    # Step 3: Revoke the consumed refresh token and issue a fresh pair.
    # Why: Extension background.js expects both `access` and rotated `refresh` in response.
    token_row.revoked = True
    new_access = create_access_token(token_row.user_id, settings)
    new_refresh, new_jti, new_expires = create_refresh_token(token_row.user_id, settings)
    db.add(
        RefreshToken(
            user_id=token_row.user_id,
            jti=new_jti,
            revoked=False,
            expires_at=new_expires,
        )
    )
    await db.commit()

    return {"access": new_access, "refresh": new_refresh}


@router.get("/repo")
async def list_repositories(
    user: User = Depends(get_current_user),
    client: httpx.AsyncClient = Depends(get_http_client),
    settings: Settings = Depends(get_settings),
) -> JSONResponse:
    """List accessible GitHub repositories along with the user's saved selection."""
    if not user.github_access_token_encrypted:
        return JSONResponse(
            status_code=status.HTTP_401_UNAUTHORIZED,
            content={"message": "Account is not linked with GITHUB"},
        )

    github_token = decrypt_github_token(user.github_access_token_encrypted, settings)
    repos = await list_user_repos(client, github_token)
    return JSONResponse(content={"list": repos, "selected_repo": user.selected_repo})


@router.put("/repo/selected")
async def save_selected_repository(
    body: SelectedRepoRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, str]:
    """Persist the user's selected target GitHub repository in PostgreSQL."""
    # Step 1: Validate 'owner/repo' path format before persisting.
    repo_path = validate_repo_full_name(body.repo_path)

    # Step 2: Update the user's saved repository selection atomically.
    await db.execute(
        update(User).where(User.id == user.id).values(selected_repo=repo_path)
    )
    await db.commit()
    return {"selected_repo": repo_path}


@router.get("/submissions/latest")
async def get_latest_submission(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, dict[str, Any] | None]:
    """Return the user's most recent uploaded submission from synced_submissions."""
    rows = await _fetch_uploaded_submissions(db, user.id, limit=1)
    return {"submission": _serialize_synced_submission(rows[0]) if rows else None}


@router.get("/submissions")
async def list_submission_history(
    limit: int = Query(default=10, ge=1, le=50),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Return the user's recent uploaded submission history and saved repo preference."""
    rows = await _fetch_uploaded_submissions(db, user.id, limit=limit)
    return {
        "submissions": [_serialize_synced_submission(row) for row in rows],
        "selected_repo": user.selected_repo,
    }


@router.post("/profile")
async def show_profile(
    body: ProfileRequest,
    client: httpx.AsyncClient = Depends(get_http_client),
) -> dict[str, object]:
    """Fetch LeetCode user profile statistics using submitted session cookies."""
    return await fetch_user_profile(
        client=client,
        leetcode_session=body.cookies,
        csrf_token=body.csrf_token,
    )


@router.post("/datas")
async def submit_to_github(
    body: SubmitRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    client: httpx.AsyncClient = Depends(get_http_client),
    settings: Settings = Depends(get_settings),
) -> dict[str, str]:
    """Persist an intercepted Accepted submission to GitHub with Postgres idempotency."""
    # Step 1: Fail closed if the authenticated user lacks a linked GitHub OAuth token.
    user_id = user.id
    encrypted_token = user.github_access_token_encrypted
    if not encrypted_token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Account is not linked with GITHUB",
        )

    # Step 2: Atomically claim (user_id, submission_id) in synced_submissions.
    # Why: Prevents duplicate GitHub uploads on concurrent or retried extension requests.
    claim = SyncedSubmission(
        user_id=user_id,
        submission_id=body.submission_id,
        repo_path=body.repo_path,
        status="in_progress",
        question_frontend_id=body.question_frontend_id,
        title=body.title,
        lang=body.lang,
        runtime_display=body.runtime_display,
        memory_display=body.memory_display,
        runtime_percentile=body.runtime_percentile,
    )
    db.add(claim)
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        existing = await db.scalar(
            select(SyncedSubmission).where(
                SyncedSubmission.user_id == user_id,
                SyncedSubmission.submission_id == body.submission_id,
            )
        )
        if existing is not None and existing.status == "uploaded":
            _log_sync_event(
                "submission_sync",
                submission_id=body.submission_id,
                upload_result="duplicate",
                user_id=user_id,
            )
            return {
                "status": "duplicate",
                "submission_id": body.submission_id,
                "message": "Submission already uploaded",
            }
        _log_sync_event(
            "submission_sync",
            submission_id=body.submission_id,
            upload_result="in_progress_conflict",
            user_id=user_id,
        )
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Submission sync already in progress.",
        ) from None

    claim_id = claim.id

    # Step 3: Format files, push to GitHub, and finalize or release the DB claim.
    # Why: Deleting the in_progress claim on failure ensures transient errors can retry.
    try:
        submission = prepare_accepted_submission(
            question_frontend_id=body.question_frontend_id,
            title=body.title,
            lang=body.lang,
            runtime_display=body.runtime_display,
            memory_display=body.memory_display,
            runtime_percentile=body.runtime_percentile,
            code=body.code,
            content=body.content,
        )
        github_token = decrypt_github_token(encrypted_token, settings)
        await upload_solution(
            client=client,
            access_token=github_token,
            repo_full_name=body.repo_path,
            folder_name=submission.folder_name,
            ext=submission.extension,
            commit_message=submission.commit_message,
            code=submission.code,
            readme_content=submission.readme_content,
        )
        claim.status = "uploaded"
        await db.execute(
            update(User).where(User.id == user_id).values(selected_repo=body.repo_path)
        )
        await db.commit()
    except Exception as exc:
        await db.rollback()
        await db.execute(
            delete(SyncedSubmission).where(SyncedSubmission.id == claim_id)
        )
        await db.commit()
        _log_sync_event(
            "submission_sync",
            submission_id=body.submission_id,
            upload_result="failed",
            user_id=user_id,
            error_type=type(exc).__name__,
        )
        raise

    _log_sync_event(
        "submission_sync",
        submission_id=body.submission_id,
        upload_result="uploaded",
        user_id=user_id,
        lang=body.lang,
        repo_path=body.repo_path,
    )
    return {
        "status": "uploaded",
        "submission_id": body.submission_id,
        "message": "success",
    }
