# LeetRevise — Chrome Extension & FastAPI Backend

[Read the engineering case study](https://mohamedasifs.tech/work/leetrevise/)

> **Public Code Showcase**
>
> This repository is a public engineering showcase intended for technical evaluation, portfolio review, and interview discussions.
>
> The actual production application is maintained in a separate private repository. Production deployment and AWS infrastructure are managed independently for security and operational reasons.
>
> This showcase preserves the relevant application architecture and implementation while excluding sensitive credentials, private infrastructure configurations, production deployment secrets, and user data.

---

## Navigation

- [Overview, Problem Statement & Screenshots](#1-project-overview)
- [Features & Technology Stack](#4-key-features)
- [System Architecture & Sequence Flow](#6-system-architecture)
- [Frontend (MV3 Extension) & Backend Architecture](#8-frontend-architecture-frontend)
- [Authentication, Database & Security](#10-authentication-and-authorization)
- [Engineering Decisions & Challenges](#13-engineering-decisions-and-trade-offs)
- [Repository Structure, Setup & API](#15-repository-structure)
- [Testing, Production Overview & Author](#20-testing-instructions)
- Deep dives: [Architecture](docs/architecture.md) · [Security Model](docs/security.md) · [Setup Guide](docs/setup.md)

---

## 1. Project Overview

LeetRevise is a **Chrome Manifest V3 extension (`v1.2.0`)** paired with an async **FastAPI backend (`v2.0.0`)** that detects **Accepted** LeetCode submissions directly in the browser, fetches full submission code and problem metadata via same-origin GraphQL, and commits organized solution files and problem statements to a user-selected GitHub repository.

- **Chrome Web Store:** [LeetRevise](https://chromewebstore.google.com/detail/leetrevise/gigpcnianepfkkeohokfdbcgeggmdgnk)

### Screenshots

Genuine Chrome Web Store listing assets (no real user credentials or tokens):

| Overview & Repo Sync | Automatic Commits & History |
| :---: | :---: |
| ![LeetRevise overview popup showing solved counts and target repository](assets/01-overview-1280x800.jpg) | ![LeetRevise submissions history and GitHub folder layout](assets/02-submissions-1280x800.jpg) |

| GitHub OAuth Sign-In | Accepted-Only Verdict Detection |
| :---: | :---: |
| ![LeetRevise GitHub OAuth connect screen](assets/03-connect-github-1280x800.jpg) | ![LeetRevise accepted-only verdict filtering](assets/04-smart-filter-1280x800.jpg) |

## 2. Problem Statement

Developers tracking LeetCode practice in GitHub typically face three friction points:

1. **Manual copy-paste workflow:** Copying code, problem statements, and runtime/memory stats after every accepted submission is repetitive and error-prone.
2. **Broken server-side polling:** Scraping or polling LeetCode from a backend server runs into bot/Cloudflare blocks and requires storing long-lived user session cookies on the server.
3. **Duplicate or failed commits:** Polling loops and network retries can push non-accepted runs ("Run Code", Wrong Answer) or create duplicate GitHub commits.

## 3. Motivation

LeetRevise moves verdict detection **into the authenticated browser tab** using Manifest V3 `MAIN` and `ISOLATED` content-script worlds. Only finished **Accepted** submissions leave the browser, while the FastAPI backend owns GitHub OAuth token encryption, PostgreSQL idempotency claims, JWT rotation/revocation, and GitHub Contents API commits.

## 4. Key Features

Verified in `frontend/LeetRevise/` and `backend/app/`:

- **Chrome Manifest V3 dual-world interception:** `interceptor.js` (`MAIN` world) wraps both `window.fetch` and `XMLHttpRequest` to inspect `/submissions/detail/<id>/(v2/)?check/` responses without altering the stream consumed by LeetCode.
- **Accepted-only filtering & Run Code exclusion:** Regex matching ignores `runcode_...` URLs and skips any non-`SUCCESS` or non-Accepted verdict (`Number(data.status_code) === 10` / `status_msg === "Accepted"`).
- **Same-origin GraphQL detail fetch:** Runs `submissionDetails(submissionIdV2: $submissionId)` directly inside the LeetCode tab with `credentials: "include"` and the page `csrftoken`, eliminating backend submission polling.
- **String-safe 64-bit submission IDs:** Preserved and validated as digit strings (`/^[0-9]+$/`) across JS and Python to avoid integer overflow or coercion issues.
- **Origin-verified `MAIN` → `ISOLATED` relay:** `relay.js` checks both `event.source === globalScope` and `event.origin === globalScope.location?.origin` before calling `chrome.runtime.sendMessage`.
- **Idempotent GitHub sync with safe failure recovery:** PostgreSQL `UNIQUE (user_id, submission_id)` claim (`status="in_progress"`) prevents duplicate uploads on concurrent/retried requests; failed claims are deleted so transient errors remain retryable.
- **Organized GitHub output:** Creates `<0001>-<Title>/code.<ext>` and `readme.md` (creating `readme.md` only if missing so multi-language submissions do not hit HTTP 422), with commit messages recording runtime, memory, and runtime percentile. Supports 30+ language slugs.
- **GitHub OAuth + rotating JWTs:** Server-side OAuth code exchange with signed CSRF `state`, allowlisted `chrome.identity` redirect URIs, Fernet-encrypted GitHub access tokens at rest, 30-minute access JWTs, and JTI-tracked refresh token rotation/revocation (`POST /verify/`, `POST /accounts/logout/`).
- **Popup dashboard & persistent history:** Displays solved difficulty counts, target repository picker (persisted server-side via `PUT /repo/selected`), latest upload status, and recent submission history (`GET /submissions`).

## 5. Technology Stack

| Layer | Technologies |
| :--- | :--- |
| **Chrome Extension (`frontend/`)** | Chrome Manifest V3, Vanilla ES Modules (JavaScript), `chrome.identity`, `chrome.storage`, `chrome.cookies`, `chrome.scripting`, `lottie.min.js`, Node.js `node:test` |
| **Backend API (`backend/`)** | Python `3.12`, FastAPI (`>=0.115`), Uvicorn, `httpx`, `pydantic-settings`, `PyJWT`, `cryptography` (Fernet) |
| **Database & Migrations** | PostgreSQL (`asyncpg` / `psycopg`), SQLAlchemy `2.x` async ORM, Alembic (`aiosqlite` for test support) |
| **External APIs** | LeetCode GraphQL API, GitHub OAuth & REST Contents API (`2022-11-28`) |
| **Deployment Tooling (Concept)** | Docker, AWS ECS Fargate, Amazon ECR, Secrets Manager, CloudWatch, Cloudflare Tunnel, GitHub Actions + OIDC |

## 6. System Architecture

```mermaid
flowchart LR
    subgraph Browser["Chrome / Edge Browser (Manifest V3)"]
        LC["LeetCode Page"]
        MAIN["interceptor.js\n(MAIN world: fetch + XHR)"]
        ISO["relay.js\n(ISOLATED world: origin check)"]
        SW["background.js\n(Service Worker + JWT refresh)"]
        Popup["popup.js / index.html\n(Overview & History UI)"]
    end

    subgraph Backend["FastAPI Backend (v2.0.0)"]
        Routes["app/api/routes.py\n(OAuth, JWT, Sync, Repo, History)"]
        Sec["app/core/security.py\n(HS256 JWT + Fernet)"]
        LCSvc["app/services/leetcode_service.py\n(Profile & Path Formatting)"]
        GHSvc["app/services/github_service.py\n(OAuth & Contents API)"]
    end

    PG[("PostgreSQL\nusers · refresh_tokens\nsynced_submissions")]
    GH["GitHub OAuth & REST API"]
    LCGQL["LeetCode GraphQL API"]

    LC -->|"Poll /check/"| MAIN
    MAIN -->|"Same-origin submissionDetails"| LCGQL
    MAIN -->|"window.postMessage"| ISO
    ISO -->|"chrome.runtime.sendMessage"| SW
    Popup <-->|"runtime messages"| SW
    SW -->|"Bearer JWT"| Routes
    Routes --> Sec
    Routes --> PG
    Routes --> LCSvc --> LCGQL
    Routes --> GHSvc --> GH
```

## 7. Request and Data Flow (Submission to GitHub Commit)

```mermaid
sequenceDiagram
    actor User
    participant LC as LeetCode Web App
    participant MAIN as interceptor.js (MAIN)
    participant ISO as relay.js (ISOLATED)
    participant SW as background.js (SW)
    participant API as FastAPI Backend
    participant DB as PostgreSQL
    participant GH as GitHub Contents API

    User->>LC: Click Submit
    LC->>LC: Poll /submissions/detail/<id>/(v2/)?check/
    MAIN->>MAIN: Clone fetch/XHR response, check state=SUCCESS & Accepted
    MAIN->>LC: POST /graphql/ (submissionDetails, credentials: include)
    LC-->>MAIN: Code, metrics, language, question HTML
    MAIN->>ISO: window.postMessage(ACCEPTED_SUBMISSION)
    ISO->>ISO: Verify event.source === window & exact origin
    ISO->>SW: chrome.runtime.sendMessage(ACCEPTED_SUBMISSION)
    SW->>SW: Validate numeric ID, check session seen-set & token expiry
    opt Access JWT expired
        SW->>API: POST /verify/ (refresh JWT)
        API->>DB: Verify unrevoked JTI, revoke old, store new JTI
        API-->>SW: Rotated access + refresh JWTs
    end
    SW->>API: POST /datas (Bearer access JWT)
    API->>DB: INSERT synced_submissions (status='in_progress')
    alt Duplicate (already uploaded)
        DB-->>API: IntegrityError -> status == 'uploaded'
        API-->>SW: 200 {"status": "duplicate"}
    else First attempt
        API->>API: Decrypt GitHub token via Fernet
        API->>GH: GET /repos/{owner}/{repo} (resolve default branch)
        API->>GH: GET/PUT <0001>-<Title>/readme.md (if missing)
        API->>GH: GET/PUT <0001>-<Title>/code.<ext>
        API->>DB: UPDATE status='uploaded' & users.selected_repo
        API-->>SW: 200 {"status": "uploaded"}
    end
    SW->>SW: Mark ID seen in chrome.storage.session & update lastSubmission
```

## 8. Frontend Architecture (`frontend/`)

- **`LeetRevise/manifest.json`:** Declares Manifest V3 permissions (`identity`, `storage`, `cookies`, `scripting`), `host_permissions` (`https://leetcode.com/*`), module service worker (`background.js`), and dual content scripts at `document_start`.
- **`LeetRevise/interceptor.js`:** Guards against double injection (`__leetReviseFetchPatched`), clones `fetch` responses out-of-band, wraps `XMLHttpRequest` (`open`/`send` + `WeakMap` metadata), filters Accepted verdicts, queries `submissionDetails`, and posts validated events to `window.location.origin`.
- **`LeetRevise/relay.js`:** Guards against double registration (`__leetReviseRelayInstalled`), verifies source window and origin, and bridges events across Chrome's CSP boundary to `background.js`.
- **`LeetRevise/background.js`:** Hot-attaches scripts to pre-existing open LeetCode tabs on install/startup, manages `chrome.identity.launchWebAuthFlow` OAuth, handles JWT expiry checks & rotation, revokes refresh tokens on sign-out, enforces in-flight deduplication, and marks IDs seen **only after HTTP 200** from `/datas`.
- **`LeetRevise/config.js`:** Explicit `ENV` (`development` | `production`) resolver that fails closed on unknown environment names.
- **`LeetRevise/popup.js` & `index.html`:** Renders Overview (solved counts, proportional difficulty bar, repo dropdown) and Submissions (latest sync card + backend history).
- **`tests/test_extension.mjs`:** Automated Node.js test suite exercising config resolution, popup helpers, interception, relay checks, and background sync behavior with mocked Chrome/fetch APIs.

## 9. Backend Architecture (`backend/`)

- **`app/main.py`:** Configures stdout INFO logging, shared `httpx.AsyncClient` lifespan management, CORS middleware, and conditionally disables `/docs`, `/redoc`, and `/openapi.json` when `APP_ENV=production`.
- **`app/core/config.py`:** Validates `DATABASE_URL` (PostgreSQL drivers only), Fernet key format, non-empty secrets, comma-separated `EXTENSION_REDIRECT_URL` allowlist, and HTTPS/non-local origin enforcement in production. Keeps operational tuning constants (token TTLs, HTTP timeouts, DB pool sizes) as typed defaults in code rather than `.env`.
- **`app/core/security.py`:** HS256 JWT minting/verification with strict `type` checks (`access`, `refresh`, `oauth_state`) and Fernet encryption/decryption for GitHub OAuth tokens.
- **`app/api/routes.py`:** All HTTP endpoints, structured JSON sync event logging (`_log_sync_event`, omitting cookies, tokens, and source code), allowlisted redirect resolution, and PostgreSQL idempotency claims.
- **`app/services/github_service.py`:** Repository path validation (`owner/repo`, blocking `.` and `..`), paginated `/user/repos`, default-branch discovery, SHA-aware Contents API uploads.
- **`app/services/leetcode_service.py`:** Language-to-extension mapping, zero-padded 4-digit folder naming, `/` sanitization, performance commit message builder, and `/profile` GraphQL lookup.
- **`app/db/models.py` & `alembic/`:** Async SQLAlchemy models and 3 sequential Alembic migrations.

## 10. Authentication and Authorization

1. **Extension → Backend OAuth:** `background.js` passes `chrome.identity.getRedirectURL()` to `GET /accounts/github/login/?redirect_uri=...`. The backend checks it against `EXTENSION_REDIRECT_URL`, signs a short-lived `oauth_state` JWT (nonce + `redirect_uri`, 10-min TTL), and redirects to GitHub (`scope=repo read:user`).
2. **Callback & Token Minting:** The backend verifies `oauth_state`, exchanges the GitHub code server-side, looks up immutable `github_id`, stores the Fernet-encrypted GitHub token in `users`, and mints a 30-minute access JWT + JTI-tracked refresh JWT.
3. **Refresh Rotation & Revocation:** `POST /verify/` validates `type="refresh"`, confirms the JTI row exists and is unrevoked, marks it revoked, and issues a fresh pair. `POST /accounts/logout/` revokes the JTI idempotently.

## 11. Database Design

PostgreSQL managed via SQLAlchemy async + Alembic (`backend/alembic/versions/`):

```mermaid
erDiagram
    USERS ||--o{ REFRESH_TOKENS : owns
    USERS ||--o{ SYNCED_SUBMISSIONS : records

    USERS {
        int id PK
        bigint github_id UK
        varchar github_username
        varchar github_avatar_url
        text github_access_token_encrypted
        varchar selected_repo
        timestamptz created_at
        timestamptz updated_at
    }

    REFRESH_TOKENS {
        int id PK
        int user_id FK
        varchar jti UK
        boolean revoked
        timestamptz expires_at
        timestamptz created_at
    }

    SYNCED_SUBMISSIONS {
        int id PK
        int user_id FK
        varchar submission_id
        varchar repo_path
        varchar status
        varchar question_frontend_id
        varchar title
        varchar lang
        varchar runtime_display
        varchar memory_display
        float runtime_percentile
        timestamptz created_at
        timestamptz updated_at
    }
```

- `synced_submissions` enforces `UNIQUE (user_id, submission_id)` for atomic idempotency claims and indexes `(user_id, updated_at)` for fast history queries.
- **Note on hosting:** The backend code connects via standard `DATABASE_URL` (SQLAlchemy + `asyncpg`/`psycopg`) and does **not** import a Supabase SDK; any managed PostgreSQL provider (including Supabase PostgreSQL) works.

## 12. Security Architecture

Full breakdown in [docs/security.md](docs/security.md). Highlights:

- GitHub OAuth client secret stays strictly server-side; user GitHub access tokens are encrypted with Fernet at rest.
- Strict JWT purpose separation (`access` vs `refresh` vs `oauth_state`) prevents token confusion.
- Allowlisted `redirect_uri` validation prevents OAuth open-redirect attacks.
- `relay.js` verifies `event.source` and `event.origin` before forwarding `MAIN`-world messages.
- `validate_repo_full_name()` blocks path traversal in GitHub API paths.
- Structured logs exclude cookies, tokens, and source code.
- Production mode disables OpenAPI/Swagger endpoints and rejects HTTP redirect URLs or wildcard CORS.

## 13. Engineering Decisions and Trade-offs

- **Browser-side interception vs backend polling:** Eliminates server-side LeetCode polling, avoids Cloudflare 403 blocks, and keeps submission detection event-driven. Trade-off: depends on LeetCode's `/check/` URL pattern and `submissionDetails` GraphQL shape.
- **Two-script MV3 world split (`MAIN` + `ISOLATED`):** Only `MAIN` world can observe page `fetch`/`XHR` calls, while only `ISOLATED` world has access to `chrome.runtime` APIs. `postMessage` with strict origin checks cleanly bridges the two.
- **Claim-then-upload with rollback-delete:** Inserting `status="in_progress"` before calling GitHub stops duplicate concurrent commits; deleting the row on exception keeps transient GitHub failures retryable without blocking the user.
- **Immutable `github_id` user key:** Prevents duplicate accounts if a user renames their GitHub username.

## 14. Technical Challenges and Solutions

- **MV3 tabs already open on install/reload:** Chrome does not auto-inject manifest `content_scripts` into existing tabs. `background.js` runs `attachToOpenLeetCodeTabs()` on `onInstalled`/`onStartup` using `chrome.scripting.executeScript`, paired with idempotency flags in both scripts.
- **Multi-language solutions for the same problem:** Writing `readme.md` unconditionally caused GitHub HTTP 422 conflicts on updates. `github_service.py` checks for an existing `readme.md` SHA and only creates it when absent.
- **Non-cloned fetch streams:** Reading `response.json()` directly breaks LeetCode's own polling loop. `interceptor.js` calls `response.clone()` out-of-band before parsing.
- **Pre-confirmation dedupe bug avoidance:** `markSubmissionSeen()` runs only after backend HTTP 200 (`uploaded` or `duplicate`), ensuring failed network calls remain retryable.

## 15. Repository Structure

```text
leetrevise-extension/
├── frontend/
│   ├── LeetRevise/           # Loadable Chrome MV3 extension directory
│   │   ├── assets/           # Lottie animations & UI icons
│   │   ├── vendor/           # Bundled lottie.min.js
│   │   ├── background.js     # Service worker (OAuth, JWT rotation, sync)
│   │   ├── config.js         # Explicit dev/prod API_BASE_URL config
│   │   ├── index.html        # Extension popup HTML
│   │   ├── interceptor.js    # MAIN world fetch/XHR interceptor
│   │   ├── manifest.json     # Manifest V3 declaration
│   │   ├── popup.css         # Popup styles
│   │   ├── popup.js          # Popup UI controller & helpers
│   │   └── relay.js          # ISOLATED world message relay
│   └── tests/
│       └── test_extension.mjs
├── backend/
│   ├── alembic/              # Alembic env & 3 schema migrations
│   ├── app/
│   │   ├── api/routes.py     # FastAPI endpoints & idempotent sync flow
│   │   ├── core/config.py    # Strict pydantic-settings validation
│   │   ├── core/security.py  # JWT + Fernet cryptography
│   │   ├── db/               # SQLAlchemy base, models, async session
│   │   ├── services/         # github_service & leetcode_service
│   │   └── main.py           # FastAPI lifespan & app factory
│   ├── tests/test_api.py     # Automated FastAPI route/auth/sync tests
│   ├── .dockerignore
│   ├── .env.example
│   ├── alembic.ini
│   ├── Dockerfile
│   ├── Procfile
│   ├── requirements.txt
│   └── runtime.txt
├── docs/
│   ├── architecture.md
│   ├── security.md
│   └── setup.md
├── assets/                   # Chrome Web Store screenshots
├── .gitignore
└── README.md
```

## 16. Local Installation Instructions

See [docs/setup.md](docs/setup.md) for full details. Quick start:

```bash
# Backend
cd backend
cp .env.example .env
python -m venv .venv
source .venv/bin/activate  # or .venv\Scripts\Activate.ps1 on Windows
pip install -r requirements.txt
alembic upgrade head
uvicorn app.main:app --host 127.0.0.1 --port 8000

# Extension (Chrome / Edge)
# 1. Set ENV = "development" in frontend/LeetRevise/config.js for local testing.
# 2. Open chrome://extensions -> Developer mode -> Load unpacked -> select frontend/LeetRevise/
```

## 17. Environment Configuration

Copy `backend/.env.example` to `backend/.env`. Required settings: `APP_ENV`, `DATABASE_URL`, `JWT_SECRET_KEY`, `TOKEN_ENCRYPTION_KEY` (valid Fernet key), `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_REDIRECT_URI`, `EXTENSION_REDIRECT_URL`, and `CORS_ALLOWED_ORIGINS`.

## 18. API Documentation

| Endpoint | Method | Auth | Description |
| :--- | :--- | :--- | :--- |
| `/health` | `GET` | None | Executes `SELECT 1` against PostgreSQL |
| `/accounts/github/login/` | `GET` | Allowlisted `redirect_uri` | Starts GitHub OAuth with signed CSRF `state` |
| `/accounts/github/login/callback/` | `GET` | Signed `state` | Exchanges code, stores encrypted GitHub token, redirects with JWT pair |
| `/verify/` | `POST` | Refresh JWT body | Validates & revokes consumed JTI, returns rotated JWT pair |
| `/accounts/logout/` | `POST` | Refresh JWT body | Idempotently revokes refresh token JTI |
| `/repo` | `GET` | Bearer access JWT | Lists paginated user GitHub repos + saved `selected_repo` |
| `/repo/selected` | `PUT` | Bearer access JWT | Persists validated `owner/repo` target |
| `/submissions/latest` | `GET` | Bearer access JWT | Returns most recent uploaded submission metadata |
| `/submissions` | `GET` | Bearer access JWT | Returns up to 50 recent uploaded submissions (`limit` query param) |
| `/profile` | `POST` | LeetCode cookies body | Fetches LeetCode username & solved difficulty breakdown |
| `/datas` | `POST` | Bearer access JWT | Claims submission ID, formats code/README, commits to GitHub |

## 19. Production Architecture Overview

In the private production deployment (CI/CD workflows and infrastructure configs are excluded from this showcase):

- FastAPI runs in a non-root Docker container on **AWS ECS Fargate** (binding `127.0.0.1:8000` with `--proxy-headers`), pulling images from **Amazon ECR**, secrets from **AWS Secrets Manager**, and emitting sanitized JSON logs to **CloudWatch**.
- Public HTTPS ingress runs through **Cloudflare Tunnel**.
- CI/CD deploys through **GitHub Actions** with **AWS OIDC**.
- The Chrome extension (`ENV = "production"`) communicates with the HTTPS backend endpoint directly from `background.js`.

## 20. Testing Instructions

```bash
# Backend API tests
cd backend
pytest -v

# Extension unit & integration tests (Node.js built-in test runner)
cd ../frontend
node --test tests/test_extension.mjs
```

## 21. Known Limitations

- **`POST /profile` forwards browser cookies transiently:** To display solved counts in the popup, `background.js` reads `LEETCODE_SESSION` and `csrftoken` and sends them to `/profile` (not persisted to PostgreSQL).
- **Coupled to LeetCode internal endpoints:** Changes to `/submissions/detail/<id>/(v2/)?check/` or the `submissionDetails` GraphQL query could require interceptor updates.
- **No automated retry queue on offline sync:** Failed `/datas` attempts release the DB claim and surface the error in the popup, rather than queuing background retries with exponential backoff.
- **Preserved legacy response typo:** `fetch_user_profile()` returns key `"usernmae"` for compatibility with the popup UI contract.
- **Stuck `in_progress` claim edge case:** If the backend process crashes hard between DB claim commit and GitHub upload completion, that `(user_id, submission_id)` row remains `in_progress` until cleaned up manually or via a staleness timeout.

## 22. Future Improvements

- Move `/profile` GraphQL queries entirely into the browser context to eliminate transmitting LeetCode session cookies to the backend.
- Add stale `in_progress` claim expiration/recovery so hard process crashes never permanently block a submission ID.
- Add a persisted retry queue (e.g., `chrome.alarms`) for transient network failures.
- Replace the `"usernmae"` response key once popup consumers are migrated together.

## 23. Author

**Mohamed Asif S** — AI & Backend Engineer

- Portfolio: [mohamedasifs.tech](https://mohamedasifs.tech)
- GitHub: [github.com/MohamedAsifS](https://github.com/MohamedAsifS)
- LinkedIn: [linkedin.com/in/MohamedAsifSCode](https://www.linkedin.com/in/MohamedAsifSCode/)
- LeetCode: [leetcode.com/u/Asifar](https://leetcode.com/u/Asifar/)
- Email: [maasifar@gmail.com](mailto:maasifar@gmail.com)
