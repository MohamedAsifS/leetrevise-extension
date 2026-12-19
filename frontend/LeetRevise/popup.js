import { API_BASE_URL, ENV } from "./config.js";


export function computeDifficultyWidths(easy, medium, hard) {
  const e = Math.max(0, Number(easy) || 0);
  const m = Math.max(0, Number(medium) || 0);
  const h = Math.max(0, Number(hard) || 0);
  const total = e + m + h;
  if (total === 0) {
    return { total: 0, easyPct: 0, mediumPct: 0, hardPct: 0 };
  }
  return {
    total,
    easyPct: Number(((e / total) * 100).toFixed(2)),
    mediumPct: Number(((m / total) * 100).toFixed(2)),
    hardPct: Number(((h / total) * 100).toFixed(2)),
  };
}


export function resolveTabState(tabName) {
  const activeTab = tabName === "submissions" ? "submissions" : "overview";
  return {
    activeTab,
    showOverview: activeTab === "overview",
    showSubmissions: activeTab === "submissions",
  };
}


let storageWatcherAttached = false;


function switchTab(tabName) {
  const state = resolveTabState(tabName);
  const overviewBtn = document.getElementById("tab-btn-overview");
  const submissionsBtn = document.getElementById("tab-btn-submissions");
  const overviewPanel = document.getElementById("tab-overview");
  const submissionsPanel = document.getElementById("tab-submissions");

  overviewBtn?.classList.toggle("is-active", state.showOverview);
  submissionsBtn?.classList.toggle("is-active", state.showSubmissions);
  overviewBtn?.setAttribute("aria-selected", String(state.showOverview));
  submissionsBtn?.setAttribute("aria-selected", String(state.showSubmissions));
  overviewPanel?.classList.toggle("hidden", !state.showOverview);
  submissionsPanel?.classList.toggle("hidden", !state.showSubmissions);
}


/**
 * Choose which repository should be active in the popup dropdown and local storage.
 *
 * @param {string[]} repos - Available GitHub repositories (`owner/repo`).
 * @param {string | null | undefined} savedBackendRepo - Saved `selected_repo` from backend.
 * @param {string | null | undefined} savedLocalRepo - Saved `repo` in chrome.storage.local.
 * @returns {{ repo: string, source: "backend" | "local" | "auto" | "none" }}
 */
export function chooseInitialRepo(repos, savedBackendRepo, savedLocalRepo) {
  // Step 1: Prefer a valid backend-saved repository so selections sync across devices.
  if (savedBackendRepo && repos.includes(savedBackendRepo)) {
    return { repo: savedBackendRepo, source: "backend" };
  }

  // Step 2: Fall back to locally stored selection if valid, otherwise auto-select the first.
  if (savedLocalRepo && repos.includes(savedLocalRepo)) {
    return { repo: savedLocalRepo, source: "local" };
  }

  if (repos.length > 0) {
    return { repo: repos[0], source: "auto" };
  }

  return { repo: "", source: "none" };
}


/**
 * Format an ISO timestamp as a concise relative string (e.g. "Just now", "5m ago").
 *
 * @param {string | null | undefined} isoTimestamp - ISO 8601 timestamp string.
 * @param {number} [nowMs=Date.now()] - Current timestamp in milliseconds for deterministic tests.
 * @returns {string} Human-readable relative time label.
 */
export function formatRelativeTime(isoTimestamp, nowMs = Date.now()) {
  if (!isoTimestamp) {
    return "";
  }
  const parsedMs = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsedMs)) {
    return "";
  }
  const diffSeconds = Math.max(0, Math.floor((nowMs - parsedMs) / 1000));
  if (diffSeconds < 60) {
    return "Just now";
  }
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) {
    return `${diffMinutes}m ago`;
  }
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) {
    return `${diffHours}h ago`;
  }
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) {
    return `${diffDays}d ago`;
  }
  return new Date(parsedMs).toLocaleDateString();
}


/**
 * Format a concise problem heading from submission metadata.
 *
 * @param {Record<string, unknown>} item - Submission record from API or local cache.
 * @returns {string} Display label such as "#1 · Two Sum" or "Submission #2218539676".
 */
export function formatSubmissionTitle(item) {
  const num = item?.question_frontend_id ? String(item.question_frontend_id).trim() : "";
  const title = item?.title ? String(item.title).trim() : "";
  if (num && title) {
    return `#${num} · ${title}`;
  }
  if (title) {
    return title;
  }
  return `Submission #${String(item?.submission_id || "")}`;
}


/**
 * Combine backend submission history with local cached failure/rich metadata cleanly.
 *
 * @param {Array<Record<string, unknown>>} backendSubmissions - Rows from GET /submissions.
 * @param {Record<string, unknown> | null | undefined} localLast - Cached storage.local item.
 * @returns {{ latest: Record<string, unknown> | null, history: Array<Record<string, unknown>> }}
 */
export function mergeSubmissionDisplay(backendSubmissions, localLast) {
  // Step 1: Enrich backend rows with matching local metadata when backend columns are null.
  const enrichedHistory = (Array.isArray(backendSubmissions) ? backendSubmissions : []).map(
    (row) => {
      if (localLast && String(localLast.submission_id || "") === String(row.submission_id || "")) {
        return {
          ...localLast,
          ...row,
          question_frontend_id: row.question_frontend_id || localLast.question_frontend_id || "",
          title: row.title || localLast.title || "",
          lang: row.lang || localLast.lang || "",
          runtime_display: row.runtime_display || localLast.runtime_display || "",
          memory_display: row.memory_display || localLast.memory_display || "",
          runtime_percentile:
            row.runtime_percentile ?? localLast.runtime_percentile ?? null,
        };
      }
      return row;
    }
  );

  // Step 2: Surface a newer failed local attempt cleanly above uploaded history if present.
  if (localLast && localLast.status === "failed") {
    const topBackendMs = enrichedHistory[0]?.synced_at ? Date.parse(enrichedHistory[0].synced_at) : 0;
    const localMs = localLast.synced_at ? Date.parse(localLast.synced_at) : 0;
    if (localMs >= topBackendMs) {
      return { latest: localLast, history: enrichedHistory };
    }
  }

  return {
    latest: enrichedHistory[0] || localLast || null,
    history: enrichedHistory,
  };
}


/**
 * Load a local Lottie animation JSON cleanly with global window.lottie if present.
 *
 * @param {HTMLElement | null} container - Target DOM mount container.
 * @param {string} jsonPath - Relative extension asset JSON path.
 * @returns {Promise<unknown>} Lottie animation instance, or null if unavailable.
 */
async function mountLottieAsset(container, jsonPath) {
  if (!container || !globalThis.lottie?.loadAnimation) {
    return null;
  }
  const resp = await fetch(jsonPath);
  if (!resp.ok) {
    return null;
  }
  const animationData = await resp.json();
  container.textContent = "";
  return globalThis.lottie.loadAnimation({
    container,
    renderer: "svg",
    loop: true,
    autoplay: true,
    animationData,
  });
}


/**
 * Send a runtime message to background.js wrapped as a Promise.
 *
 * @param {Record<string, unknown>} message - Message payload for background listener.
 * @returns {Promise<any>}
 */
function sendRuntimeMessage(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        resolve(null);
        return;
      }
      resolve(response);
    });
  });
}


/**
 * Fetch JSON from the configured FastAPI backend using Bearer JWT authentication.
 *
 * @param {string} path - Route path starting with '/'.
 * @param {string} accessToken - Bearer access JWT string.
 * @param {RequestInit} [init={}] - Additional fetch options.
 * @returns {Promise<{ ok: boolean, status: number, data: any }>}
 */
async function fetchBackendJson(path, accessToken, init = {}) {
  const response = await fetch(`${API_BASE_URL}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      ...(init.headers || {}),
    },
  });
  const data = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, data };
}


function buildSubmissionUrl(submissionId) {
  const cleaned = String(submissionId || "").trim();
  if (!/^[0-9]+$/.test(cleaned)) {
    return "https://leetcode.com/submissions/";
  }
  return `https://leetcode.com/submissions/detail/${cleaned}/`;
}


function buildGitHubRepoUrl(repoPath) {
  const cleaned = String(repoPath || "").trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleaned)) {
    return null;
  }
  return `https://github.com/${cleaned}`;
}


function renderSubmissionSections(state) {
  const latestEmpty = document.getElementById("latest-empty");
  const latestContent = document.getElementById("latest-content");
  const latestStatus = document.getElementById("latest-status-pill");
  const latestTitleLink = document.getElementById("latest-title-link");
  const latestTime = document.getElementById("latest-time");
  const latestMetrics = document.getElementById("latest-metrics");
  const latestRepo = document.getElementById("latest-repo");
  const latestCodeLink = document.getElementById("latest-code-link");
  const latestErrorMsg = document.getElementById("latest-error-msg");

  if (!state.latest) {
    latestEmpty.classList.remove("hidden");
    latestContent.classList.add("hidden");
    latestStatus.className = "status-text status-muted";
    latestStatus.textContent = "Waiting";
  } else {
    const item = state.latest;
    const statusText = String(item.status || "uploaded");
    latestEmpty.classList.add("hidden");
    latestContent.classList.remove("hidden");

    if (statusText === "failed") {
      latestStatus.className = "status-text status-error";
      latestStatus.textContent = "Failed";
    } else if (statusText === "duplicate") {
      latestStatus.className = "status-text status-warn";
      latestStatus.textContent = "Duplicate";
    } else {
      latestStatus.className = "status-text status-success";
      latestStatus.textContent = "Uploaded";
    }

    const submissionUrl = buildSubmissionUrl(item.submission_id);
    latestTitleLink.textContent = formatSubmissionTitle(item);
    latestTitleLink.href = submissionUrl;
    latestCodeLink.href = submissionUrl;
    latestTime.textContent = formatRelativeTime(item.synced_at);

    const metrics = [item.lang, item.runtime_display, item.memory_display].filter(Boolean);
    if (typeof item.runtime_percentile === "number") {
      metrics.push(`beats ${Math.round(item.runtime_percentile)}%`);
    }
    latestMetrics.textContent = metrics.join(" · ");
    latestRepo.textContent = item.repo_path ? String(item.repo_path) : "No repository selected";

    if (statusText === "failed" && item.error) {
      latestErrorMsg.textContent = String(item.error);
      latestErrorMsg.classList.remove("hidden");
    } else {
      latestErrorMsg.classList.add("hidden");
      latestErrorMsg.textContent = "";
    }
  }

  const historyEmpty = document.getElementById("history-empty");
  const historyList = document.getElementById("history-list");
  const historyCount = document.getElementById("history-count-pill");
  const tabCount = document.getElementById("submissions-tab-count");

  historyList.textContent = "";
  historyCount.textContent = String(state.history.length);
  if (tabCount) {
    tabCount.textContent = String(state.history.length);
    tabCount.classList.toggle("hidden", state.history.length === 0);
  }

  if (state.history.length === 0) {
    historyEmpty.classList.remove("hidden");
    return;
  }

  historyEmpty.classList.add("hidden");
  for (const row of state.history) {
    const li = document.createElement("li");
    li.className = "history-item";

    const mainDiv = document.createElement("div");
    mainDiv.className = "history-item-main";

    const link = document.createElement("a");
    link.className = "history-item-title";
    link.textContent = formatSubmissionTitle(row);
    link.href = buildSubmissionUrl(row.submission_id);
    link.target = "_blank";
    link.rel = "noopener noreferrer";

    const sub = document.createElement("span");
    sub.className = "history-item-sub";
    const metaParts = [row.lang, row.runtime_display, row.repo_path].filter(Boolean);
    sub.textContent = metaParts.join(" · ") || String(row.status || "uploaded");

    mainDiv.appendChild(link);
    mainDiv.appendChild(sub);

    const timeSpan = document.createElement("span");
    timeSpan.className = "history-item-right";
    timeSpan.textContent = formatRelativeTime(row.synced_at);

    li.appendChild(mainDiv);
    li.appendChild(timeSpan);
    historyList.appendChild(li);
  }
}


function updateRepoLink(anchorEl, repoPath) {
  const url = buildGitHubRepoUrl(repoPath);
  if (!url) {
    anchorEl.href = "#";
    anchorEl.classList.add("disabled");
    return;
  }
  anchorEl.href = url;
  anchorEl.classList.remove("disabled");
}


async function loadProfileCard() {
  const loadingEl = document.getElementById("profile-loading");
  const errorEl = document.getElementById("profile-error");
  const errorTextEl = document.getElementById("profile-error-text");
  const contentEl = document.getElementById("profile-content");

  loadingEl.classList.remove("hidden");
  errorEl.classList.add("hidden");
  contentEl.classList.add("hidden");

  const data = await sendRuntimeMessage({ type: "GET_LATEST_DATA" });
  loadingEl.classList.add("hidden");

  if (!data || !data.status) {
    errorTextEl.textContent = String(
      data?.error || "Sign in on leetcode.com to view solved stats."
    );
    errorEl.classList.remove("hidden");
    return;
  }

  const stats = Array.isArray(data.submission) ? data.submission : [];
  const easyCount = Number(stats[0]?.count ?? 0);
  const mediumCount = Number(stats[1]?.count ?? 0);
  const hardCount = Number(stats[2]?.count ?? 0);
  const widths = computeDifficultyWidths(easyCount, mediumCount, hardCount);

  document.getElementById("profile-avatar").src =
    data.avatar && String(data.avatar).startsWith("https://")
      ? String(data.avatar)
      : "./final_48.png";
  document.getElementById("profile-username").textContent = String(data.usernmae || "Coder");

  const metaParts = [];
  if (data.country) {
    metaParts.push(String(data.country));
  }
  if (data.ranking) {
    metaParts.push(`#${Number(data.ranking).toLocaleString()}`);
  }
  document.getElementById("profile-meta").textContent = metaParts.join(" · ") || "LeetCode";

  document.getElementById("stat-total").textContent = String(widths.total);
  document.getElementById("stat-easy").textContent = String(easyCount);
  document.getElementById("stat-medium").textContent = String(mediumCount);
  document.getElementById("stat-hard").textContent = String(hardCount);

  document.getElementById("seg-easy").style.width = `${widths.easyPct}%`;
  document.getElementById("seg-medium").style.width = `${widths.mediumPct}%`;
  document.getElementById("seg-hard").style.width = `${widths.hardPct}%`;
  contentEl.classList.remove("hidden");
}


async function loadRepoAndSubmissions(accessToken) {
  const repoSelect = document.getElementById("repo-select");
  const repoPill = document.getElementById("repo-status-pill");
  const repoHint = document.getElementById("repo-hint");
  const openRepoLink = document.getElementById("open-repo-link");

  const stored = await chrome.storage.local.get(["repo", "lastSubmission"]);

  // Step 1: Fetch repositories and recent history concurrently from FastAPI.
  const [repoRes, subRes] = await Promise.all([
    fetchBackendJson("/repo", accessToken).catch(() => ({ ok: false, status: 0, data: {} })),
    fetchBackendJson("/submissions?limit=10", accessToken).catch(() => ({
      ok: false,
      status: 0,
      data: {},
    })),
  ]);

  // Step 2: Populate Target Repository selector and sync cloud vs local selection.
  if (repoRes.ok && Array.isArray(repoRes.data?.list)) {
    const repos = repoRes.data.list;
    const chosen = chooseInitialRepo(repos, repoRes.data.selected_repo, stored.repo);

    repoSelect.textContent = "";
    if (repos.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "No repositories found";
      repoSelect.appendChild(opt);
      repoSelect.disabled = true;
      repoPill.className = "status-text status-warn";
      repoPill.textContent = "Empty";
      repoHint.textContent = "Create a GitHub repository first.";
      updateRepoLink(openRepoLink, "");
    } else {
      for (const name of repos) {
        const opt = document.createElement("option");
        opt.value = name;
        opt.textContent = name;
        repoSelect.appendChild(opt);
      }
      repoSelect.disabled = false;
      repoSelect.value = chosen.repo;
      await chrome.storage.local.set({ repo: chosen.repo });
      updateRepoLink(openRepoLink, chosen.repo);

      if (chosen.source === "backend") {
        repoPill.className = "status-text status-success";
        repoPill.textContent = "Synced";
        repoHint.textContent = "";
      } else if (chosen.source === "auto") {
        repoPill.className = "status-text status-warn";
        repoPill.textContent = "Auto-selected";
        repoHint.textContent = "Pick your preferred repository above.";
      } else {
        repoPill.className = "status-text status-success";
        repoPill.textContent = "Saved";
        repoHint.textContent = "";
      }
    }
  } else {
    repoPill.className = "status-text status-error";
    repoPill.textContent = "Error";
    repoHint.textContent = String(repoRes.data?.message || repoRes.data?.detail || "Could not load repos.");
  }

  // Step 3: Populate Last Submission spotlight and History list.
  const backendRows = subRes.ok && Array.isArray(subRes.data?.submissions)
    ? subRes.data.submissions
    : [];
  const submissionState = mergeSubmissionDisplay(backendRows, stored.lastSubmission);
  renderSubmissionSections(submissionState);
}


/**
 * Initialize popup UI views, animations, event listeners, and live data hydration.
 *
 * @returns {Promise<void>}
 */
export async function initPopup() {
  const versionBadge = document.getElementById("version-badge");
  const envBadge = document.getElementById("env-badge");
  const dashboardTabs = document.getElementById("dashboard-tabs");
  const signOutBtn = document.getElementById("sign-out-btn");
  const viewAuth = document.getElementById("view-auth");
  const viewDash = document.getElementById("view-dashboard");
  const signInBtn = document.getElementById("sign-in-btn");
  const signInLabel = document.getElementById("sign-in-label");
  const authError = document.getElementById("auth-error");

  const manifestVersion = chrome.runtime?.getManifest?.().version || "1.2.0";
  versionBadge.textContent = `v${manifestVersion}`;
  if (ENV !== "production") {
    envBadge.classList.remove("hidden");
    envBadge.textContent = ENV === "development" ? "dev" : ENV.toLowerCase();
  } else {
    envBadge.classList.add("hidden");
  }

  if (!storageWatcherAttached && chrome.storage?.onChanged?.addListener) {
    storageWatcherAttached = true;
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === "local" && (changes.access || changes.refresh)) {
        initPopup().catch(() => {});
      }
    });
  }

  // Step 1: Check whether valid access/refresh JWTs exist via background.js.
  const tokenState = await sendRuntimeMessage({ type: "ToCheck" });

  if (!tokenState?.status || !tokenState.access) {
    viewAuth.classList.remove("hidden");
    viewDash.classList.add("hidden");
    dashboardTabs.classList.add("hidden");
    signOutBtn.classList.add("hidden");
    signInBtn.disabled = false;
    signInLabel.textContent = "Sign in with GitHub";
    mountLottieAsset(document.getElementById("cat-lottie"), "./assets/cat-character.json").catch(
      () => {}
    );

    signInBtn.onclick = async () => {
      signInBtn.disabled = true;
      signInLabel.textContent = "Signing in...";
      authError.classList.add("hidden");
      const oauthRes = await sendRuntimeMessage({ type: "Need_Token" });
      if (oauthRes?.data) {
        await initPopup();
        return;
      }
      signInBtn.disabled = false;
      signInLabel.textContent = "Sign in with GitHub";
      authError.textContent = String(
        oauthRes?.error || "GitHub sign-in was cancelled or failed. Please try again."
      );
      authError.classList.remove("hidden");
    };
    return;
  }

  // Step 2: Show authenticated Dashboard, wire top-bar tabs, and hydrate data.
  viewAuth.classList.add("hidden");
  viewDash.classList.remove("hidden");
  dashboardTabs.classList.remove("hidden");
  signOutBtn.classList.remove("hidden");
  signOutBtn.disabled = false;
  switchTab("overview");

  document.getElementById("tab-btn-overview").onclick = () => switchTab("overview");
  document.getElementById("tab-btn-submissions").onclick = () => switchTab("submissions");

  mountLottieAsset(
    document.getElementById("plane-lottie"),
    "./assets/paperplane-loading.json"
  ).catch(() => {});

  const repoSelect = document.getElementById("repo-select");
  const repoPill = document.getElementById("repo-status-pill");
  const repoHint = document.getElementById("repo-hint");
  const openRepoLink = document.getElementById("open-repo-link");

  repoSelect.onchange = async () => {
    const chosenRepo = repoSelect.value;
    if (!chosenRepo) {
      return;
    }
    await chrome.storage.local.set({ repo: chosenRepo });
    updateRepoLink(openRepoLink, chosenRepo);
    repoPill.className = "status-text status-muted";
    repoPill.textContent = "Saving";

    const saveRes = await fetchBackendJson("/repo/selected", tokenState.access, {
      method: "PUT",
      body: JSON.stringify({ repo_path: chosenRepo }),
    }).catch(() => ({ ok: false, data: {} }));

    if (saveRes.ok) {
      repoPill.className = "status-text status-success";
      repoPill.textContent = "Saved";
      repoHint.textContent = "";
    } else {
      repoPill.className = "status-text status-warn";
      repoPill.textContent = "Local only";
      repoHint.textContent = "Saved locally; server sync will retry later.";
    }
  };

  document.getElementById("retry-profile-btn").onclick = () => {
    loadProfileCard().catch(() => {});
  };

  signOutBtn.onclick = async () => {
    signOutBtn.disabled = true;
    await sendRuntimeMessage({ type: "SIGN_OUT" });
    if (chrome.storage?.local?.remove) {
      await chrome.storage.local.remove(["access", "refresh", "repo", "lastSubmission"]);
    }
    if (chrome.storage?.session?.remove) {
      await chrome.storage.session.remove(["seenSubmissionIds"]);
    }
    await initPopup();
  };

  await Promise.all([
    loadProfileCard().catch(() => {}),
    loadRepoAndSubmissions(tokenState.access).catch(() => {}),
  ]);
}


if (typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", () => {
    initPopup().catch(() => {});
  });
}
