from __future__ import annotations

from datetime import datetime, timedelta, timezone
import secrets
from typing import Any
import uuid

from cryptography.fernet import Fernet, InvalidToken
from fastapi import HTTPException, status
import jwt

from app.core.config import Settings

JWT_ALGORITHM = "HS256"


def _get_fernet(settings: Settings) -> Fernet:
    """Build Fernet cipher from configured encryption key."""
    return Fernet(settings.token_encryption_key.encode("utf-8"))


def create_oauth_state(settings: Settings, redirect_uri: str | None = None) -> str:
    """Create a short-lived signed state JWT for GitHub OAuth CSRF protection."""
    # Step 1: Stamp expiration window, cryptographic nonce, and validated redirect URI.
    # Why: Prevents OAuth CSRF, replay, and untrusted redirect tampering across callback hops.
    now = datetime.now(timezone.utc)
    payload: dict[str, Any] = {
        "type": "oauth_state",
        "nonce": secrets.token_urlsafe(16),
        "iat": now,
        "exp": now + timedelta(minutes=settings.oauth_state_expire_minutes),
    }
    if redirect_uri:
        payload["redirect_uri"] = redirect_uri

    # Step 2: Sign claims using JWT_SECRET_KEY.
    # Why: Only this backend can verify state authenticity during GitHub's callback.
    return jwt.encode(payload, settings.jwt_secret_key, algorithm=JWT_ALGORITHM)


def verify_oauth_state(state: str, settings: Settings) -> dict[str, Any]:
    """Verify OAuth callback state signature, expiry, and purpose, returning its claims."""
    return decode_jwt(state, expected_type="oauth_state", settings=settings)


def encrypt_github_token(raw_token: str, settings: Settings) -> str:
    """Encrypt a GitHub OAuth access token before persisting it to PostgreSQL."""
    # Step 1: Reject empty tokens before encryption.
    # Why: Prevents storing unusable blank credentials.
    if not raw_token.strip():
        raise ValueError("GitHub access token cannot be empty.")

    # Step 2: Encrypt with authenticated Fernet symmetric encryption.
    # Why: Ensures database backups or read leaks do not expose plaintext GitHub repo tokens.
    return _get_fernet(settings).encrypt(raw_token.encode("utf-8")).decode("utf-8")


def decrypt_github_token(encrypted_token: str, settings: Settings) -> str:
    """Decrypt a stored GitHub OAuth access token."""
    try:
        return _get_fernet(settings).decrypt(encrypted_token.encode("utf-8")).decode("utf-8")
    except InvalidToken as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Stored GitHub token could not be decrypted.",
        ) from exc


def create_access_token(user_id: int, settings: Settings) -> str:
    """Mint a short-lived access JWT for API authorization."""
    # Step 1: Set user subject and 30-minute access expiration.
    # Why: Extension background script inspects `exp` directly to trigger refresh.
    now = datetime.now(timezone.utc)
    payload = {
        "sub": str(user_id),
        "type": "access",
        "iat": now,
        "exp": now + timedelta(minutes=settings.access_token_expire_minutes),
    }
    return jwt.encode(payload, settings.jwt_secret_key, algorithm=JWT_ALGORITHM)


def create_refresh_token(user_id: int, settings: Settings) -> tuple[str, str, datetime]:
    """Mint a long-lived refresh JWT and return (token, jti, expires_at)."""
    # Step 1: Generate a unique JTI tracked in PostgreSQL for rotation and revocation.
    # Why: Matches Django SimpleJWT's rotate + blacklist behavior with one DB table.
    now = datetime.now(timezone.utc)
    jti = uuid.uuid4().hex
    expires_at = now + timedelta(days=settings.refresh_token_expire_days)
    payload = {
        "sub": str(user_id),
        "type": "refresh",
        "jti": jti,
        "iat": now,
        "exp": expires_at,
    }
    token = jwt.encode(payload, settings.jwt_secret_key, algorithm=JWT_ALGORITHM)
    return token, jti, expires_at


def decode_jwt(token: str, expected_type: str, settings: Settings) -> dict[str, Any]:
    """Decode and validate JWT signature, expiration, and expected token type."""
    # Step 1: Verify cryptographic signature and expiration timestamp.
    # Why: Fail closed on tampered, malformed, or expired tokens.
    try:
        payload: dict[str, Any] = jwt.decode(
            token,
            settings.jwt_secret_key,
            algorithms=[JWT_ALGORITHM],
        )
    except jwt.PyJWTError as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired token.",
        ) from exc

    # Step 2: Enforce token purpose (`access`, `refresh`, or `oauth_state`).
    # Why: Prevents a refresh token or OAuth state token from being accepted as an access token.
    if payload.get("type") != expected_type:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid token type.",
        )

    if expected_type in {"access", "refresh"} and not payload.get("sub"):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Token subject is missing.",
        )

    return payload
