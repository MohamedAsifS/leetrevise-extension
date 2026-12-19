# Architecture Overview — LeetRevise

This document maps the verified runtime architecture across `frontend/LeetRevise/` (Chrome MV3 extension) and `backend/app/` (FastAPI `v2.0.0`).

## Chrome MV3 Execution Worlds

Manifest V3 separates page JavaScript from privileged extension APIs. LeetRevise uses three distinct execution contexts:

1. **`MAIN` world (`interceptor.js`):** Shares `window.fetch` and `XMLHttpRequest` with the LeetCode page so it can observe `/submissions/detail/<id>/(v2/)?check/` polling responses out-of-band (`response.clone()`) and execute same-origin GraphQL requests (`credentials: "include"`). It has **no** access to `chrome.*` APIs.
2. **`ISOLATED` world (`relay.js`):** Runs in the same DOM frame with an isolated JS heap and access to `chrome.runtime.sendMessage`. Validates `event.source === globalScope` and `event.origin === globalScope.location.origin` before forwarding `ACCEPTED_SUBMISSION` messages.
3. **Service worker (`background.js`):** Owns `chrome.identity`, `chrome.storage`, `chrome.cookies`, `chrome.scripting`, JWT expiration/rotation, in-flight deduplication, and all authenticated HTTP calls to the FastAPI backend.

## Backend Layering

- **`app/main.py`:** Lifespan-managed shared `httpx.AsyncClient`, structured stdout JSON logging, CORS middleware, and conditional OpenAPI disabling when `APP_ENV=production`.
- **`app/api/routes.py`:** HTTP routing, Pydantic request validation (`SubmitRequest.submission_id` enforces `/^[0-9]+$/`), OAuth state verification, bearer JWT auth dependency (`get_current_user`), and PostgreSQL idempotency claims.
- **`app/core/config.py` & `app/core/security.py`:** Fail-closed environment validation, HS256 JWT mint/verify with `type` enforcement, and Fernet symmetric encryption.
- **`app/services/github_service.py`:** GitHub OAuth code exchange, paginated repository listing, default branch lookup, and SHA-aware Contents API file creation/update.
- **`app/services/leetcode_service.py`:** Language slug → extension mapping (30+ languages), 4-digit problem folder naming, `/` sanitization, commit message formatting, and profile lookup.
- **`app/db/models.py` & `alembic/`:** Three tables (`users`, `refresh_tokens`, `synced_submissions`) evolved across 3 Alembic migrations.

## Idempotent Sync State Machine

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Claimed: INSERT synced_submissions (status='in_progress')
    Idle --> Duplicate: IntegrityError & existing.status == 'uploaded'
    Idle --> Conflict409: IntegrityError & existing.status == 'in_progress'
    Claimed --> Uploaded: GitHub readme/code PUT succeeds -> UPDATE status='uploaded'
    Claimed --> Deleted: Exception -> ROLLBACK & DELETE claim row (retryable)
    Uploaded --> [*]
    Duplicate --> [*]
    Deleted --> Idle
```

## Production Deployment Topology (Conceptual)

Production infrastructure manifests and CI/CD workflows are omitted from this showcase.

```mermaid
flowchart LR
    Ext["Chrome / Edge Extension\n(ENV=production)"] --> CF["Cloudflare Edge + Tunnel"]
    CF --> ECS["AWS ECS Fargate\n(Non-root FastAPI container)"]
    ECS --> SM["AWS Secrets Manager"]
    ECS --> CW["CloudWatch JSON Logs"]
    ECS --> PG["Managed PostgreSQL"]
    ECS --> GH["GitHub OAuth & REST API"]
```
