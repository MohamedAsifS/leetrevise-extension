from __future__ import annotations

import base64
import re
from typing import Any
from urllib.parse import quote, urlencode

from fastapi import HTTPException, status
import httpx

from app.core.config import Settings

GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize"
GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token"
GITHUB_API_BASE = "https://api.github.com"
_REPO_NAME_PATTERN = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")


def validate_repo_full_name(repo_full_name: str) -> str:
    """Validate and normalize an 'owner/repo' GitHub repository path."""
    cleaned = repo_full_name.strip()
    if not _REPO_NAME_PATTERN.match(cleaned):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid repository path; expected 'owner/repo'.",
        )
    owner, repo = cleaned.split("/", 1)
    if owner in {".", ".."} or repo in {".", ".."}:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid repository path; expected 'owner/repo'.",
        )
    return cleaned


def _github_headers(access_token: str) -> dict[str, str]:
    """Build standard authenticated GitHub REST API headers."""
    return {
        "Authorization": f"Bearer {access_token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }


def build_authorize_url(settings: Settings, state: str) -> str:
    """Build the GitHub OAuth authorization redirect URL."""
    query = urlencode(
        {
            "client_id": settings.github_client_id,
            "redirect_uri": settings.github_redirect_uri,
            "scope": "repo read:user",
            "state": state,
            "prompt": "consent",
        }
    )
    return f"{GITHUB_AUTHORIZE_URL}?{query}"


async def exchange_code_for_token(
    client: httpx.AsyncClient,
    settings: Settings,
    code: str,
) -> str:
    """Exchange a GitHub OAuth authorization code for an access token."""
    # Step 1: Post code and client credentials to GitHub token endpoint.
    # Why: Keeps GitHub client_secret server-side while obtaining user's OAuth token.
    try:
        response = await client.post(
            GITHUB_TOKEN_URL,
            headers={"Accept": "application/json"},
            data={
                "client_id": settings.github_client_id,
                "client_secret": settings.github_client_secret,
                "code": code,
                "redirect_uri": settings.github_redirect_uri,
            },
        )
    except httpx.RequestError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Network error while exchanging GitHub OAuth code.",
        ) from exc

    if response.status_code != 200:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Failed to exchange GitHub OAuth code.",
        )

    # Step 2: Validate that GitHub returned an access_token rather than an OAuth error.
    # Why: GitHub returns HTTP 200 with {"error": ...} for expired/invalid codes.
    payload = response.json()
    access_token = payload.get("access_token")
    if not access_token:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=payload.get("error_description") or "GitHub access token missing.",
        )
    return str(access_token)


async def fetch_github_user(
    client: httpx.AsyncClient,
    access_token: str,
) -> dict[str, Any]:
    """Fetch authenticated GitHub user profile (id, login, avatar_url)."""
    try:
        response = await client.get(
            f"{GITHUB_API_BASE}/user",
            headers=_github_headers(access_token),
        )
    except httpx.RequestError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Network error while fetching GitHub user profile.",
        ) from exc

    if response.status_code != 200:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Failed to fetch GitHub user profile.",
        )
    data = response.json()
    return {
        "id": int(data["id"]),
        "login": str(data["login"]),
        "avatar_url": data.get("avatar_url"),
    }


async def list_user_repos(
    client: httpx.AsyncClient,
    access_token: str,
) -> list[str]:
    """Return full names (owner/repo) of all repositories accessible to the user."""
    repos: list[str] = []
    page = 1

    # Step 1: Paginate through all user-accessible GitHub repositories.
    # Why: Users with >100 repositories need full pagination to see every target repo.
    while True:
        try:
            response = await client.get(
                f"{GITHUB_API_BASE}/user/repos",
                headers=_github_headers(access_token),
                params={"per_page": 100, "page": page},
            )
        except httpx.RequestError as exc:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Network error while listing GitHub repositories.",
            ) from exc

        if response.status_code == 401:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="GitHub authorization expired. Please sign in again.",
            )
        if response.status_code != 200:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Failed to list GitHub repositories.",
            )

        items = response.json()
        if not items:
            break

        repos.extend(str(item["full_name"]) for item in items)
        if len(items) < 100:
            break
        page += 1

    return repos


async def _get_file_sha(
    client: httpx.AsyncClient,
    headers: dict[str, str],
    repo_full_name: str,
    file_path: str,
    branch: str,
) -> str | None:
    """Return existing file blob SHA on the branch, or None if not found."""
    quoted_path = quote(file_path, safe="/")
    try:
        response = await client.get(
            f"{GITHUB_API_BASE}/repos/{repo_full_name}/contents/{quoted_path}",
            headers=headers,
            params={"ref": branch},
        )
    except httpx.RequestError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Network error checking GitHub path '{file_path}'.",
        ) from exc

    if response.status_code == 404:
        return None
    if response.status_code != 200:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Failed to check GitHub path '{file_path}'.",
        )
    return str(response.json()["sha"])


async def _put_file(
    client: httpx.AsyncClient,
    headers: dict[str, str],
    repo_full_name: str,
    file_path: str,
    message: str,
    content_text: str,
    branch: str,
    sha: str | None = None,
) -> None:
    """Create or update a repository file via the GitHub Contents API."""
    quoted_path = quote(file_path, safe="/")
    encoded_content = base64.b64encode(content_text.encode("utf-8")).decode("ascii")
    payload: dict[str, Any] = {
        "message": message,
        "content": encoded_content,
        "branch": branch,
    }
    if sha is not None:
        payload["sha"] = sha

    try:
        response = await client.put(
            f"{GITHUB_API_BASE}/repos/{repo_full_name}/contents/{quoted_path}",
            headers=headers,
            json=payload,
        )
    except httpx.RequestError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Network error uploading '{file_path}' to GitHub.",
        ) from exc

    if response.status_code not in {200, 201}:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Failed to upload '{file_path}' to GitHub.",
        )


async def upload_solution(
    client: httpx.AsyncClient,
    access_token: str,
    repo_full_name: str,
    folder_name: str,
    ext: str,
    commit_message: str,
    code: str,
    readme_content: str,
) -> None:
    """Upload or update a LeetCode solution and readme.md in the target GitHub repo."""
    # Step 1: Validate repo format before constructing GitHub API URLs.
    # Why: Prevents malformed paths or traversal characters from reaching GitHub requests.
    repo_full_name = validate_repo_full_name(repo_full_name)

    headers = _github_headers(access_token)

    # Step 2: Fetch repository metadata to resolve its actual default branch.
    # Why: Repositories using 'master' or custom default branches fail if 'main' is hardcoded.
    try:
        repo_resp = await client.get(
            f"{GITHUB_API_BASE}/repos/{repo_full_name}",
            headers=headers,
        )
    except httpx.RequestError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Network error accessing repository '{repo_full_name}'.",
        ) from exc

    if repo_resp.status_code != 200:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Failed to access repository '{repo_full_name}'.",
        )
    branch = str(repo_resp.json().get("default_branch") or "main")

    code_path = f"{folder_name}/code{ext}"
    readme_path = f"{folder_name}/readme.md"

    # Step 3: Check whether code.<ext> already exists on the default branch.
    # Why: Existing files require their blob SHA to update; new problems also get readme.md.
    code_sha = await _get_file_sha(client, headers, repo_full_name, code_path, branch)

    if code_sha is None:
        # Step 4: Create readme.md only if it does not already exist in the problem folder.
        # Why: Avoids 422 errors if the user later submits a second language for the same problem.
        readme_sha = await _get_file_sha(client, headers, repo_full_name, readme_path, branch)
        if readme_sha is None:
            await _put_file(
                client=client,
                headers=headers,
                repo_full_name=repo_full_name,
                file_path=readme_path,
                message="Readme uploaded",
                content_text=readme_content,
                branch=branch,
            )

    # Step 5: Create or update the solution code file with performance commit metadata.
    # Why: Keeps problem solution history traceable per submission on GitHub.
    await _put_file(
        client=client,
        headers=headers,
        repo_full_name=repo_full_name,
        file_path=code_path,
        message=commit_message,
        content_text=code,
        branch=branch,
        sha=code_sha,
    )
