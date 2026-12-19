// background.js
import { API_BASE_URL } from "./config.js";

const SUBMISSION_ID_PATTERN = /^[0-9]+$/;
const inFlightSubmissionIds = new Set();


/**
 * Attach relay.js and interceptor.js to already-open leetcode.com tabs after reload/startup.
 *
 * @returns {Promise<void>}
 */
async function attachToOpenLeetCodeTabs() {
  if (!chrome.tabs?.query || !chrome.scripting?.executeScript) {
    return;
  }

  // Step 1: Query active LeetCode tabs left open before the extension installed or reloaded.
  // Why: Chrome MV3 does not auto-inject declared content_scripts into pre-existing tabs.
  const tabs = await chrome.tabs.query({ url: ["https://leetcode.com/*"] });
  for (const tab of tabs) {
    if (typeof tab.id !== "number") {
      continue;
    }
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["relay.js"],
        world: "ISOLATED",
      });
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["interceptor.js"],
        world: "MAIN",
      });
    } catch (err) {
      console.log("[LeetRevise] Skipped tab attach:", tab.id, err?.message || "Unavailable");
    }
  }
}

if (chrome.runtime?.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => {
    attachToOpenLeetCodeTabs().catch(() => {});
  });
}

if (chrome.runtime?.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    attachToOpenLeetCodeTabs().catch(() => {});
  });
}


/**
 * Decode a JWT payload object without verifying its signature (used to inspect `exp`).
 *
 * @param {string} token - JWT access token string.
 * @returns {Record<string, unknown>} Decoded JSON claims object.
 */
function decodeJwt(token) {
  // Step 1: Extract the Base64URL-encoded payload segment and normalize padding characters.
  const base64Url = token.split(".")[1];
  const base64 = base64Url.replace(/-/g, "+").replace(/_/g, "/");

  // Step 2: Decode UTF-8 JSON claims cleanly for expiration timestamp checks.
  const jsonPayload = decodeURIComponent(
    atob(base64)
      .split("")
      .map((c) => "%" + ("00" + c.charCodeAt(0).toString(16)).slice(-2))
      .join("")
  );
  return JSON.parse(jsonPayload);
}


/**
 * Check whether a submission ID has already been confirmed by the backend in this session.
 *
 * @param {string} submissionId - Numeric submission ID string.
 * @returns {Promise<boolean>} True if backend already confirmed upload or duplicate.
 */
async function isSubmissionSeen(submissionId) {
  const stored = await chrome.storage.session.get(["seenSubmissionIds"]);
  const seenIds = Array.isArray(stored.seenSubmissionIds) ? stored.seenSubmissionIds : [];
  return seenIds.includes(submissionId);
}


/**
 * Record a backend-confirmed submission ID in session storage to prevent duplicate syncs.
 *
 * @param {string} submissionId - Numeric submission ID string.
 * @returns {Promise<void>}
 */
async function markSubmissionSeen(submissionId) {
  // Step 1: Read existing session list and append only if missing.
  // Why: Called solely after backend HTTP 200 confirmation so failures remain retryable.
  const stored = await chrome.storage.session.get(["seenSubmissionIds"]);
  const seenIds = Array.isArray(stored.seenSubmissionIds) ? stored.seenSubmissionIds : [];
  if (seenIds.includes(submissionId)) {
    return;
  }
  seenIds.push(submissionId);
  await chrome.storage.session.set({ seenSubmissionIds: seenIds.slice(-50) });
}


/**
 * Persist sanitized display metadata for the most recent submission sync attempt.
 *
 * @param {Record<string, unknown>} record - Display-only submission metadata (no tokens/code).
 * @returns {Promise<void>}
 */
async function saveLastSubmissionRecord(record) {
  await chrome.storage.local.set({ lastSubmission: record });
}


/**
 * Forward an intercepted Accepted submission payload to the FastAPI backend for GitHub sync.
 *
 * @param {Record<string, unknown>} submissionPayload - Accepted submission fields from interceptor.js.
 * @returns {Promise<Record<string, unknown>>} Backend response JSON object.
 */
async function handleAcceptedSubmission(submissionPayload) {
  // Step 1: Validate the submission ID as a non-empty digit string without numeric coercion.
  // Why: Preserves 64-bit submission IDs (> INT32_MAX) cleanly and rejects malformed payloads.
  const submissionId = String(submissionPayload?.submission_id || "");
  if (!SUBMISSION_ID_PATTERN.test(submissionId)) {
    throw new Error("Invalid submission_id in intercepted payload");
  }

  // Step 2: Skip if already confirmed in session storage or currently in flight.
  if (inFlightSubmissionIds.has(submissionId) || (await isSubmissionSeen(submissionId))) {
    return { status: "duplicate", submission_id: submissionId, message: "Already processed" };
  }

  // Step 3: Track in-flight ID and always clear it in finally, even on transient errors.
  // Why: Prevents stuck in-memory locks when backend or network failures occur.
  inFlightSubmissionIds.add(submissionId);
  let selectedRepoPath = "";
  try {
    // Step 4: Verify extension auth tokens and read selected target GitHub repository.
    const isAuthenticated = await tokenValidator();
    if (!isAuthenticated) {
      throw new Error("User is not signed in");
    }

    const repoPath = await get_path();
    if (!repoPath) {
      throw new Error("No GitHub repository selected");
    }
    selectedRepoPath = repoPath;

    const { access } = await getToken();
    const requestBody = {
      ...submissionPayload,
      submission_id: submissionId,
      repo_path: repoPath,
    };

    // Step 5: Post accepted submission payload to FastAPI /datas.
    // Why: Backend handles Postgres idempotency and authenticated GitHub Contents API upload.
    const result = await sendJson("datas", requestBody, access);

    // Step 6: Mark submission seen and persist display summary ONLY after HTTP 200 confirmation.
    if (result?.status === "uploaded" || result?.status === "duplicate") {
      await markSubmissionSeen(submissionId);
      await saveLastSubmissionRecord({
        submission_id: submissionId,
        question_frontend_id: String(submissionPayload?.question_frontend_id || ""),
        title: String(submissionPayload?.title || ""),
        lang: String(submissionPayload?.lang || ""),
        runtime_display: String(submissionPayload?.runtime_display || "N/A"),
        memory_display: String(submissionPayload?.memory_display || "N/A"),
        runtime_percentile:
          typeof submissionPayload?.runtime_percentile === "number"
            ? submissionPayload.runtime_percentile
            : null,
        repo_path: repoPath,
        status: String(result.status),
        error: null,
        synced_at: new Date().toISOString(),
      });
    }

    console.log(
      "LeetRevise sync result:",
      JSON.stringify({
        submission_id: submissionId,
        status: result?.status || "unknown",
        message: result?.message || "",
      })
    );
    return result;
  } catch (err) {
    // Step 7: Surface failed sync attempt in local popup state without storing secrets/code.
    await saveLastSubmissionRecord({
      submission_id: submissionId,
      question_frontend_id: String(submissionPayload?.question_frontend_id || ""),
      title: String(submissionPayload?.title || ""),
      lang: String(submissionPayload?.lang || ""),
      runtime_display: String(submissionPayload?.runtime_display || "N/A"),
      memory_display: String(submissionPayload?.memory_display || "N/A"),
      runtime_percentile: null,
      repo_path: selectedRepoPath,
      status: "failed",
      error: String(err?.message || "Sync failed"),
      synced_at: new Date().toISOString(),
    }).catch(() => {});
    throw err;
  } finally {
    inFlightSubmissionIds.delete(submissionId);
  }
}


/**
 * Route extension messages from the popup UI and content-script relay.
 */
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.type === "ACCEPTED_SUBMISSION") {
    handleAcceptedSubmission(request.payload)
      .then((result) => sendResponse({ ok: true, result }))
      .catch((err) => {
        console.log("LeetRevise sync error:", err?.message || "Sync failed");
        sendResponse({ ok: false, error: err?.message || "Sync failed" });
      });
    return true;
  }

  if (request.type === "GET_LATEST_DATA") {
    async function control() {
      try {
        const leetCookie = await getcookies();
        const csrf = await getCsrf();
        const data = await sendJson("profile", {
          status_code: false,
          cookies: leetCookie,
          csrf_token: csrf,
          repo_path: null,
        });
        sendResponse(data);
      } catch (err) {
        console.log("LeetRevise profile error:", err?.message || "Failed to load profile");
        sendResponse({ status: false, error: err?.message || "Failed to load profile" });
      }
    }
    control();
    return true;
  }

  if (request.type === "Need_Token") {
    async function control() {
      try {
        await initialTrigger();
        const result = await tokenValidator();
        if (!result) {
          sendResponse({ data: false, error: "Received invalid session token." });
          return;
        }
        sendResponse({ data: true, error: null });
      } catch (err) {
        console.log("LeetRevise OAuth error:", err?.message || "OAuth failed");
        sendResponse({ data: false, error: err?.message || "GitHub sign-in failed" });
      }
    }
    control();
    return true;
  }

  if (request.type === "ToCheck") {
    async function control() {
      try {
        const result = await tokenValidator();
        if (!result) {
          sendResponse(null);
          return;
        }
        const { access } = await getToken();
        if (access) {
          sendResponse({ access, status: true });
        } else {
          sendResponse(null);
        }
      } catch (err) {
        console.log("LeetRevise token check error:", err?.message || "Check failed");
        sendResponse(null);
      }
    }
    control();
    return true;
  }

  if (request.type === "SIGN_OUT") {
    async function control() {
      try {
        // Step 1: Best-effort server-side refresh token revocation before clearing storage.
        const { refresh } = await getToken();
        if (refresh) {
          const controller =
            typeof AbortController !== "undefined" ? new AbortController() : null;
          const timer = controller ? setTimeout(() => controller.abort(), 3000) : null;
          try {
            await fetch(`${API_BASE_URL}/accounts/logout/`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ refresh }),
              ...(controller ? { signal: controller.signal } : {}),
            });
          } catch (_) {
            // Local logout must succeed even if backend is temporarily unreachable.
          } finally {
            if (timer) {
              clearTimeout(timer);
            }
          }
        }

        // Step 2: Clear local tokens, repo selection, display summary, and session IDs.
        if (chrome.storage?.local?.remove) {
          await chrome.storage.local.remove(["access", "refresh", "repo", "lastSubmission"]);
        }
        if (chrome.storage?.session?.remove) {
          await chrome.storage.session.remove(["seenSubmissionIds"]);
        }
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || "Failed to sign out" });
      }
    }
    control();
    return true;
  }

  return false;
});


/**
 * Launch interactive GitHub OAuth flow via chrome.identity and store returned JWTs.
 *
 * @returns {Promise<{access: string, refresh: string}>} Stored JWT access and refresh pair.
 */
async function initialTrigger() {
  return new Promise((resolve, reject) => {
    // Step 1: Include this browser's exact chrome.identity redirect URL so unpacked
    // Edge/Chrome installs and Web Store releases redirect back to the caller cleanly.
    const redirectUri = chrome.identity?.getRedirectURL
      ? chrome.identity.getRedirectURL()
      : "";
    const loginUrl = redirectUri
      ? `${API_BASE_URL}/accounts/github/login/?redirect_uri=${encodeURIComponent(redirectUri)}`
      : `${API_BASE_URL}/accounts/github/login/`;

    chrome.identity.launchWebAuthFlow(
      {
        url: loginUrl,
        interactive: true,
      },
      (url) => {
        if (chrome.runtime.lastError || !url) {
          reject(chrome.runtime.lastError || new Error("OAuth flow cancelled"));
          return;
        }

        try {
          // Step 2: Parse extension redirect query parameters for tokens or OAuth errors.
          const parsedUrl = new URL(url);
          const errorParam = parsedUrl.searchParams.get("error");
          if (errorParam) {
            reject(new Error(`OAuth failed: ${errorParam}`));
            return;
          }

          const accessValue = parsedUrl.searchParams.get("access");
          const refreshValue = parsedUrl.searchParams.get("refresh");
          if (!accessValue || !refreshValue) {
            reject(new Error("Missing access or refresh token in callback"));
            return;
          }

          // Step 3: Persist access and refresh JWTs in chrome.storage.local.
          chrome.storage.local
            .set({ access: accessValue, refresh: refreshValue })
            .then(() => resolve({ access: accessValue, refresh: refreshValue }))
            .catch((err) => reject(err));
        } catch (err) {
          reject(err);
        }
      }
    );
  });
}


/**
 * Read stored access and refresh JWTs from extension local storage.
 *
 * @returns {Promise<{access: string | undefined, refresh: string | undefined}>}
 */
async function getToken() {
  return new Promise((resolve) => {
    chrome.storage.local.get(["access", "refresh"], (result) => {
      resolve({
        access: result.access,
        refresh: result.refresh,
      });
    });
  });
}


/**
 * Exchange a refresh JWT at FastAPI POST /verify/ for a rotated access and refresh pair.
 *
 * @param {string} refresh - Current refresh JWT string.
 * @returns {Promise<boolean>} True if token rotation succeeded and new tokens were saved.
 */
async function refreshToken(refresh) {
  try {
    // Step 1: Request rotated token pair from FastAPI /verify/.
    const response = await fetch(`${API_BASE_URL}/verify/`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ refresh }),
    });
    if (!response.ok) {
      return false;
    }

    const result = await response.json();
    if (!result.access || !result.refresh) {
      return false;
    }

    // Step 2: Persist the newly rotated access and refresh tokens.
    await chrome.storage.local.set({
      access: result.access,
      refresh: result.refresh,
    });
    return true;
  } catch (err) {
    console.log("Error refreshing token:", err?.message || "Network error");
    return false;
  }
}


/**
 * Verify that an access JWT exists and is unexpired, refreshing it automatically when needed.
 *
 * @returns {Promise<boolean>} True if a valid access JWT is available for API requests.
 */
async function tokenValidator() {
  // Step 1: Load access and refresh tokens from storage.
  const { access, refresh } = await getToken();
  if (!access || !refresh) {
    return false;
  }

  // Step 2: Decode JWT expiration and rotate via refreshToken() if expired.
  try {
    const decoded = decodeJwt(access);
    const now = Date.now() / 1000;
    if (decoded.exp < now) {
      return await refreshToken(refresh);
    }
    return true;
  } catch (err) {
    console.log("Invalid access token:", err?.message || "Decode error");
    return false;
  }
}


/**
 * Read the browser's LEETCODE_SESSION cookie for popup profile queries.
 *
 * @returns {Promise<string>} LEETCODE_SESSION cookie value.
 */
async function getcookies() {
  return new Promise((resolve, reject) => {
    chrome.cookies.get(
      { url: "https://leetcode.com", name: "LEETCODE_SESSION" },
      (cookie) => {
        if (cookie) {
          resolve(cookie.value);
        } else {
          reject(new Error("LEETCODE_SESSION cookie not found"));
        }
      }
    );
  });
}


/**
 * Read the browser's LeetCode csrftoken cookie for popup profile queries.
 *
 * @returns {Promise<string>} csrftoken cookie value.
 */
async function getCsrf() {
  return new Promise((resolve, reject) => {
    chrome.cookies.get(
      { url: "https://leetcode.com", name: "csrftoken" },
      (cookie) => {
        if (cookie) {
          resolve(cookie.value);
        } else {
          reject(new Error("csrftoken cookie not found"));
        }
      }
    );
  });
}


/**
 * Send a JSON POST request to the FastAPI backend with optional Bearer authentication.
 *
 * @param {string} path - Backend route path without leading slash.
 * @param {Record<string, unknown>} payload - JSON body object.
 * @param {string | null} [access=null] - Optional Bearer access JWT.
 * @returns {Promise<Record<string, unknown>>} Parsed JSON response from backend.
 */
async function sendJson(path, payload, access = null) {
  // Step 1: Attach Authorization Bearer header only when an access token is supplied.
  const headers = {
    "Content-Type": "application/json",
  };
  if (access) {
    headers.Authorization = `Bearer ${access}`;
  }

  // Step 2: Execute POST request and surface FastAPI error details on non-2xx responses.
  const response = await fetch(`${API_BASE_URL}/${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.detail || data.message || `HTTP ${response.status}`);
  }
  return data;
}


/**
 * Retrieve the currently selected GitHub repository (`owner/repo`) from local storage.
 *
 * @returns {Promise<string | undefined>} Selected repository path, if configured.
 */
async function get_path() {
  return new Promise((resolve) => {
    chrome.storage.local.get(["repo"], (value) => {
      resolve(value.repo);
    });
  });
}
