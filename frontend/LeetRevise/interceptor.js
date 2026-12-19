(function installLeetReviseInterceptor(globalScope) {
  "use strict";

  const MESSAGE_SOURCE = "leetrevise-interceptor";
  const CHECK_URL_PATTERN = /\/submissions\/detail\/(\d+)\/(?:v2\/)?check\//;
  const LEETCODE_GRAPHQL_URL = "https://leetcode.com/graphql/";
  const SUBMISSION_DETAIL_QUERY = `
    query submissionDetails($submissionId: ID!) {
      submissionDetails(submissionIdV2: $submissionId) {
        id
        statusCode
        runtime
        memory
        runtimeDisplay
        memoryDisplay
        code
        runtimePercentile
        lang {
          name
          verboseName
        }
        question {
          questionId
          questionFrontendId
          title
          titleSlug
          content
        }
      }
    }
  `;

  // Step 1: Prevent duplicate wrapping on hot-attach via chrome.scripting.
  if (globalScope.__leetReviseFetchPatched) {
    return;
  }
  globalScope.__leetReviseFetchPatched = true;

  const originalFetch = globalScope.fetch;
  const OriginalXhr = globalScope.XMLHttpRequest;
  const xhrRequestMeta = new WeakMap();
  const inFlightIds = new Set();
  const dispatchedIds = new Set();

  /**
   * Extract the URL string from any supported window.fetch resource argument.
   *
   * @param {string | URL | Request} resource - Argument passed to window.fetch.
   * @returns {string} Resolved request URL string, or empty string if unavailable.
   */
  function extractRequestUrl(resource) {
    if (typeof resource === "string") {
      return resource;
    }
    if (resource && typeof resource.href === "string") {
      return resource.href;
    }
    if (resource && typeof resource.url === "string") {
      return resource.url;
    }
    return "";
  }

  /**
   * Extract the numeric submission ID as a string from a LeetCode check URL.
   *
   * @param {string} url - Request URL from fetch or XMLHttpRequest.
   * @returns {string | null} Submission ID string, or null for non-submission URLs.
   */
  function extractSubmissionId(url) {
    // Step 1: Match only numeric submission IDs on /submissions/detail/<id>/(v2/)?check/.
    // Why: Automatically ignores "Run Code" URLs (runcode_...) and unrelated API calls.
    const match = String(url || "").match(CHECK_URL_PATTERN);
    return match ? match[1] : null;
  }

  /**
   * Check whether a parsed /check/ response represents a finished Accepted verdict.
   *
   * @param {unknown} data - Parsed JSON body from /submissions/detail/<id>/(v2/)?check/.
   * @returns {boolean} True only when judging finished and the submission was Accepted.
   */
  function isAcceptedCheckPayload(data) {
    if (!data || typeof data !== "object") {
      return false;
    }
    return (
      data.state === "SUCCESS" &&
      (Number(data.status_code) === 10 || data.status_msg === "Accepted")
    );
  }

  /**
   * Read the CSRF token cookie exposed to the LeetCode page context.
   *
   * @returns {string} CSRF token value, or empty string when absent.
   */
  function getCsrfTokenFromCookies() {
    const cookieString = globalScope.document?.cookie || "";
    const match = cookieString.match(/(?:^|;\s*)csrftoken=([^;]+)/);
    return match ? decodeURIComponent(match[1]) : "";
  }

  /**
   * Fetch full code, metrics, and question HTML using LeetCode's submissionIdV2 GraphQL query.
   *
   * @param {string} submissionId - Submission ID string extracted from /check/.
   * @returns {Promise<object>} Normalized Accepted submission payload for the relay/backend.
   */
  async function fetchAcceptedDetails(submissionId) {
    // Step 1: Send the exact same-origin GraphQL query used by LeetCode's frontend.
    // Why: Running inside the browser tab avoids backend polling and Cloudflare 403 blocks.
    const csrfToken = getCsrfTokenFromCookies();
    const headers = {
      "Content-Type": "application/json",
      "x-operation-name": "submissionDetails",
    };
    if (csrfToken) {
      headers["x-csrftoken"] = csrfToken;
    }

    const response = await originalFetch.call(globalScope, LEETCODE_GRAPHQL_URL, {
      method: "POST",
      credentials: "include",
      headers,
      body: JSON.stringify({
        operationName: "submissionDetails",
        query: SUBMISSION_DETAIL_QUERY,
        variables: { submissionId },
      }),
    });

    if (!response.ok) {
      throw new Error(`LeetCode GraphQL returned HTTP ${response.status}`);
    }

    // Step 2: Validate GraphQL payload and verify Accepted statusCode (10) with code present.
    // Why: Distinguishes GraphQL errors or incomplete details from ready Accepted data.
    const payload = await response.json();
    if (Array.isArray(payload?.errors) && payload.errors.length > 0) {
      throw new Error("LeetCode GraphQL returned errors");
    }

    const details = payload?.data?.submissionDetails;
    if (!details || Number(details.statusCode) !== 10 || details.code == null) {
      throw new Error("Submission details unavailable or not Accepted");
    }

    const question = details.question || {};
    const lang = details.lang || {};
    const langName = String(lang.name || lang.verboseName || "");
    const questionFrontendId = String(
      question.questionFrontendId || question.questionId || ""
    );
    const title = String(question.title || question.titleSlug || "");

    if (!langName || !questionFrontendId || !title) {
      throw new Error("Incomplete submission metadata in GraphQL response");
    }

    return {
      submission_id: submissionId,
      question_frontend_id: questionFrontendId,
      title,
      lang: langName,
      runtime_display: details.runtimeDisplay || details.runtime || "N/A",
      memory_display: details.memoryDisplay || details.memory || "N/A",
      runtime_percentile:
        typeof details.runtimePercentile === "number" ? details.runtimePercentile : null,
      code: String(details.code),
      content: String(question.content || ""),
    };
  }

  /**
   * Process a parsed /check/ response payload and dispatch Accepted submissions once.
   *
   * @param {string} submissionId - Numeric submission ID string.
   * @param {unknown} checkData - Parsed JSON body from fetch or XHR /check/ response.
   * @returns {Promise<void>}
   */
  async function processCheckData(submissionId, checkData) {
    // Step 1: Ignore pending/started checks before performing any extra requests.
    if (!checkData || typeof checkData !== "object" || checkData.state !== "SUCCESS") {
      return;
    }

    // Step 2: Log non-Accepted terminal verdicts cleanly and skip sync.
    if (!isAcceptedCheckPayload(checkData)) {
      console.log(
        "[LeetRevise] Submission skipped:",
        submissionId,
        checkData.status_msg || checkData.status_code || "not Accepted"
      );
      return;
    }

    if (inFlightIds.has(submissionId) || dispatchedIds.has(submissionId)) {
      return;
    }

    // Step 3: Fetch submissionDetails in-browser and clear in-flight tracking in finally.
    // Why: Ensures transient GraphQL errors do not permanently block retries on later polls.
    inFlightIds.add(submissionId);
    try {
      const payload = await fetchAcceptedDetails(submissionId);
      const targetOrigin =
        globalScope.location?.origin && globalScope.location.origin !== "null"
          ? globalScope.location.origin
          : "https://leetcode.com";
      globalScope.postMessage(
        {
          source: MESSAGE_SOURCE,
          type: "ACCEPTED_SUBMISSION",
          payload,
        },
        targetOrigin
      );
      dispatchedIds.add(submissionId);
      console.log("[LeetRevise] Accepted submission captured:", submissionId);
    } catch (err) {
      console.log("[LeetRevise] Skipped submission:", submissionId, err?.message);
    } finally {
      inFlightIds.delete(submissionId);
    }
  }

  /**
   * Inspect a cloned fetch Response without touching the original stream returned to LeetCode.
   *
   * @param {string} submissionId - Numeric submission ID string.
   * @param {Response} clonedResponse - Cloned fetch Response safe to read out-of-band.
   * @returns {Promise<void>}
   */
  async function inspectFetchCheckResponse(submissionId, clonedResponse) {
    let checkData;
    try {
      checkData = await clonedResponse.json();
    } catch {
      return;
    }
    await processCheckData(submissionId, checkData);
  }

  // Step 2: Hook window.fetch when available in the MAIN world.
  if (typeof originalFetch === "function") {
    globalScope.fetch = async function interceptedFetch(...args) {
      const response = await originalFetch.apply(this, args);
      try {
        const url = extractRequestUrl(args[0]) || response?.url || "";
        const submissionId = extractSubmissionId(url);
        if (submissionId && response?.ok && typeof response.clone === "function") {
          inspectFetchCheckResponse(submissionId, response.clone());
        }
      } catch (err) {
        console.log("[LeetRevise] Fetch inspection error:", err?.message);
      }
      return response;
    };
  }

  // Step 3: Also hook XMLHttpRequest for bundles/clients calling /check/ via XHR or axios.
  // Why: Guarantees interception even if a page bundle uses XMLHttpRequest or cached fetch.
  if (OriginalXhr && OriginalXhr.prototype) {
    const originalOpen = OriginalXhr.prototype.open;
    const originalSend = OriginalXhr.prototype.send;

    OriginalXhr.prototype.open = function interceptedXhrOpen(method, url, ...rest) {
      xhrRequestMeta.set(this, { url: String(url || "") });
      return originalOpen.call(this, method, url, ...rest);
    };

    OriginalXhr.prototype.send = function interceptedXhrSend(...args) {
      this.addEventListener(
        "load",
        function onLoadInspect() {
          try {
            if (this.status < 200 || this.status >= 300) {
              return;
            }
            const meta = xhrRequestMeta.get(this);
            const url = this.responseURL || meta?.url || "";
            const submissionId = extractSubmissionId(url);
            if (!submissionId) {
              return;
            }
            const rawBody =
              this.responseType === "json"
                ? this.response
                : JSON.parse(String(this.responseText || "null"));
            processCheckData(submissionId, rawBody);
          } catch (err) {
            console.log("[LeetRevise] XHR inspection error:", err?.message);
          }
        },
        { once: true }
      );
      return originalSend.apply(this, args);
    };
  }

  console.log("[LeetRevise] Interceptor active (fetch + XHR)");
})(globalThis);
