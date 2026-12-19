from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from fastapi import HTTPException, status
import httpx

LEETCODE_GRAPHQL_URL = "https://leetcode.com/graphql/"
CHROME_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)

LANGUAGE_EXTENSIONS: dict[str, str] = {
    "c": ".c",
    "c++": ".cpp",
    "cpp": ".cpp",
    "c#": ".cs",
    "csharp": ".cs",
    "bash": ".sh",
    "dart": ".dart",
    "elixir": ".ex",
    "erlang": ".erl",
    "go": ".go",
    "golang": ".go",
    "java": ".java",
    "javascript": ".js",
    "kotlin": ".kt",
    "mysql": ".sql",
    "ms sql server": ".sql",
    "mssql": ".sql",
    "oracle": ".sql",
    "oraclesql": ".sql",
    "php": ".php",
    "pandas": ".py",
    "pythondata": ".py",
    "postgresql": ".sql",
    "python": ".py",
    "python3": ".py",
    "racket": ".rkt",
    "ruby": ".rb",
    "rust": ".rs",
    "scala": ".scala",
    "swift": ".swift",
    "typescript": ".ts",
}

USER_QUERY = """
query {
  user {
    username
  }
}
"""

PROFILE_QUERY = """
query combinedQuery($username: String!) {
  matchedUser(username: $username) {
    username
    profile {
      countryName
      userAvatar
      ranking
    }
    submitStats {
      acSubmissionNum {
        difficulty
        count
        submissions
      }
    }
  }
}
"""


@dataclass(frozen=True)
class AcceptedSubmission:
    """Prepared LeetCode submission payload ready for GitHub upload."""

    folder_name: str
    extension: str
    commit_message: str
    code: str
    readme_content: str


def build_leetcode_headers(leetcode_session: str, csrf_token: str) -> dict[str, str]:
    """Construct authenticated LeetCode request headers from browser cookies."""
    return {
        "Content-Type": "application/json",
        "User-Agent": CHROME_USER_AGENT,
        "x-csrftoken": csrf_token,
        "cookie": f"csrftoken={csrf_token};LEETCODE_SESSION={leetcode_session}",
        "Referer": "https://leetcode.com/",
        "Origin": "https://leetcode.com",
    }


def resolve_extension(lang: str) -> str:
    """Map a LeetCode language slug or display name to a file extension."""
    ext = LANGUAGE_EXTENSIONS.get(lang.strip().lower())
    if ext is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Unsupported LeetCode language: {lang}",
        )
    return ext


def format_problem_number(question_id: str | int) -> str:
    """Zero-pad numeric problem identifiers to 4 digits."""
    return str(question_id).strip().zfill(4)


async def _post_graphql(
    client: httpx.AsyncClient,
    headers: dict[str, str],
    query: str,
    variables: dict[str, Any],
) -> dict[str, Any]:
    """Execute a LeetCode GraphQL query and validate its JSON response."""
    # Step 1: Send the GraphQL query and translate transient network errors into HTTP 502.
    # Why: Prevents unhandled httpx exceptions from masking upstream transport failures.
    try:
        response = await client.post(
            LEETCODE_GRAPHQL_URL,
            headers=headers,
            json={"query": query, "variables": variables},
        )
    except httpx.RequestError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Network error while contacting LeetCode GraphQL.",
        ) from exc

    # Step 2: Verify HTTP 200 status and absence of GraphQL error objects.
    # Why: Distinguishes valid responses from LeetCode errors or Cloudflare rejections.
    if response.status_code != 200:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="LeetCode GraphQL request failed.",
        )
    payload: dict[str, Any] = response.json()
    if payload.get("errors"):
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="LeetCode GraphQL returned errors.",
        )
    return payload


async def _require_authenticated_username(
    client: httpx.AsyncClient,
    headers: dict[str, str],
) -> str:
    """Resolve the logged-in LeetCode username or raise 401 when cookies are invalid."""
    user_payload = await _post_graphql(client, headers, USER_QUERY, {})
    user_obj = (user_payload.get("data") or {}).get("user") or {}
    username = user_obj.get("username")
    if not username:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired LeetCode session cookies.",
        )
    return str(username)


async def fetch_user_profile(
    client: httpx.AsyncClient,
    leetcode_session: str,
    csrf_token: str,
) -> dict[str, Any]:
    """Fetch LeetCode username and solved stats in the extension's expected format."""
    headers = build_leetcode_headers(leetcode_session, csrf_token)

    # Step 1: Resolve the logged-in LeetCode username from session cookies.
    # Why: LeetCode's matchedUser query requires an explicit username argument.
    username = await _require_authenticated_username(client, headers)

    # Step 2: Query public profile metrics and solved counts by difficulty.
    # Why: Preserves the 'usernmae' key required by the compiled extension popup bundle.
    profile_payload = await _post_graphql(
        client,
        headers,
        PROFILE_QUERY,
        {"username": username},
    )
    matched = (profile_payload.get("data") or {}).get("matchedUser")
    if not matched:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="LeetCode profile not found.",
        )

    profile = matched.get("profile") or {}
    ac_nums = (matched.get("submitStats") or {}).get("acSubmissionNum") or []

    return {
        "usernmae": matched["username"],
        "avatar": profile.get("userAvatar"),
        "country": profile.get("countryName"),
        "ranking": profile.get("ranking"),
        "submission": ac_nums[1:],
        "status": True,
    }


def prepare_accepted_submission(
    question_frontend_id: str,
    title: str,
    lang: str,
    runtime_display: str,
    memory_display: str,
    runtime_percentile: float | None,
    code: str,
    content: str,
) -> AcceptedSubmission:
    """Build folder name, file extension, commit message, and readme for GitHub upload."""
    # Step 1: Resolve the target source file extension from the LeetCode language name.
    # Why: Fails fast with HTTP 400 if an unrecognized language is passed.
    ext = resolve_extension(lang)

    # Step 2: Build the performance commit message with safe handling for missing percentiles.
    # Why: Avoids TypeError when LeetCode omits runtimePercentile on fast/custom runs.
    speed_part = (
        f", beating {round(runtime_percentile)}% in speed."
        if runtime_percentile is not None
        else "."
    )
    commit_message = (
        f"Runs in {runtime_display} using {memory_display}{speed_part} - LeetRevise"
    )

    # Step 3: Normalize the folder name and markdown problem statement.
    # Why: Replaces '/' in problem titles so GitHub creates a single folder per problem.
    question_number = format_problem_number(question_frontend_id)
    safe_title = title.strip().replace("/", "-")
    folder_name = f"{question_number}-{safe_title}"
    readme_content = f"# {title.strip()}\n\n{content}"

    return AcceptedSubmission(
        folder_name=folder_name,
        extension=ext,
        commit_message=commit_message,
        code=code,
        readme_content=readme_content,
    )
