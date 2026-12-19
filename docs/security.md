# Security Model — LeetRevise

Every control below is verified directly against `frontend/LeetRevise/` and `backend/app/`.

## 1. OAuth & Session Security

| Control | Implementation | Purpose |
| :--- | :--- | :--- |
| Signed CSRF `state` JWT | `create_oauth_state` / `verify_oauth_state` (`app/core/security.py`) | Binds a 16-byte cryptographic nonce, 10-min expiry, and validated `redirect_uri`. |
| Allowlisted extension redirects | `_resolve_extension_redirect_url` (`app/api/routes.py`) | Fails closed (`400`) on any redirect URL outside `EXTENSION_REDIRECT_URL`. |
| Server-side OAuth code exchange | `exchange_code_for_token` (`app/services/github_service.py`) | Keeps `GITHUB_CLIENT_SECRET` strictly on the backend. |
| Fernet token encryption at rest | `encrypt_github_token` / `decrypt_github_token` | Encrypts user GitHub access tokens before writing to `users.github_access_token_encrypted`. |
| JWT purpose isolation | `decode_jwt(..., expected_type=...)` | Prevents `oauth_state` or `refresh` tokens from authenticating protected routes as `access` tokens. |
| Refresh token rotation & revocation | `refresh_tokens` table + `POST /verify/` + `POST /accounts/logout/` | Tracks every refresh JTI in PostgreSQL, revokes on use/logout, and rejects replays with `401`. |

## 2. Browser Extension Security

- **Minimal host permissions:** `manifest.json` requests host permissions only for `https://leetcode.com/*`.
- **Untrusted page boundary:** `relay.js` verifies both `event.source === globalScope` and `event.origin === globalScope.location.origin` before relaying messages from the `MAIN` world.
- **No source code/tokens in popup display records:** `saveLastSubmissionRecord()` stores display metadata only (problem ID, title, language, runtime/memory, status, error text).
- **Explicit environment resolution:** `config.js` throws on unknown `ENV` values instead of falling back silently across dev/prod endpoints.
- **Log hygiene:** Backend `_log_sync_event()` writes JSON containing `event`, `submission_id`, `upload_result`, `user_id`, and (on failure) `error_type`—never cookies, JWTs, GitHub tokens, or submitted code.

## 3. Input Validation & Production Hardening

- **Submission ID regex:** `^[0-9]+$` enforced both in `background.js` and `SubmitRequest`.
- **GitHub path validation:** `validate_repo_full_name()` accepts only `owner/repo` matching `^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$` and blocks `.` / `..` segments.
- **Production config enforcement:** Under `APP_ENV=production`, `Settings._validate_urls()` enforces `https://` redirect URLs and rejects local/wildcard CORS origins, while `create_app()` disables `/docs`, `/redoc`, and `/openapi.json`.
- **Non-root container:** `backend/Dockerfile` creates and switches to `appuser` and binds `127.0.0.1:8000` with `--proxy-headers`.

## 4. Known Security Notes

- **`POST /profile` cookie forwarding:** LeetCode session cookies (`LEETCODE_SESSION`, `csrftoken`) are forwarded to `/profile` transiently in memory to query public profile stats and are not stored in PostgreSQL or logged. Moving this call directly into the browser tab is listed under future improvements.
- **Long-lived refresh token TTL default:** `refresh_token_expire_days` defaults to `3650` days in `config.py` so users stay signed into the browser extension until they explicitly sign out or revoke the JTI server-side.
