# Local Setup Guide — LeetRevise

## Prerequisites

- Python `3.12+`
- Node.js `20+` (for running extension tests via `node --test`)
- PostgreSQL database (local or managed)
- A GitHub OAuth App (`repo` and `read:user` scopes)
- Chrome or Edge browser

## 1. Create a GitHub OAuth App

1. In GitHub **Settings → Developer settings → OAuth Apps**, create a new OAuth App.
2. Set the Authorization callback URL to:
   `http://localhost:8000/accounts/github/login/callback/`
3. Copy the Client ID and Client Secret into `backend/.env`.

## 2. Configure and Run the Backend

```bash
cd backend
cp .env.example .env

# Generate strong secrets:
python -c "import secrets; print(secrets.token_urlsafe(48))"
python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"

# Install dependencies & run migrations
python -m venv .venv
source .venv/bin/activate  # PowerShell: .venv\Scripts\Activate.ps1
pip install -r requirements.txt
alembic upgrade head

# Start local API server
uvicorn app.main:app --host 127.0.0.1 --port 8000
```

## 3. Load the Chrome Extension Locally

1. Edit `frontend/LeetRevise/config.js` and set `ENV = "development"` so requests go to `http://localhost:8000`.
2. Open `chrome://extensions` (or `edge://extensions`), enable **Developer mode**, click **Load unpacked**, and select `frontend/LeetRevise/`.
3. Copy the assigned Extension ID from the extensions card.
4. Set in `backend/.env`:
   ```env
   EXTENSION_REDIRECT_URL=https://<YOUR_EXTENSION_ID>.chromiumapp.org/
   CORS_ALLOWED_ORIGINS=chrome-extension://<YOUR_EXTENSION_ID>
   ```
5. Restart the FastAPI server and click **Sign in with GitHub** inside the popup.

## 4. Run Automated Tests

```bash
# Backend tests (uses SQLite/aiosqlite & mocked upstream calls)
cd backend
pytest -v

# Extension tests (Node.js built-in test runner)
cd ../frontend
node --test tests/test_extension.mjs
```

## 5. Docker

```bash
cd backend
docker build -t leetrevise-backend .
docker run --rm --env-file .env -p 127.0.0.1:8000:8000 leetrevise-backend
```
