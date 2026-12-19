(function installLeetReviseRelay(globalScope) {
  "use strict";

  const MESSAGE_SOURCE = "leetrevise-interceptor";

  // Step 1: Guard against duplicate registration when programmatic attach runs alongside manifest.
  // Why: Prevents sending the same ACCEPTED_SUBMISSION payload twice to background.js.
  if (globalScope.__leetReviseRelayInstalled) {
    return;
  }
  globalScope.__leetReviseRelayInstalled = true;

  /**
   * Forward validated Accepted submission events from MAIN world to the background worker.
   *
   * @param {MessageEvent} event - Window postMessage event from the LeetCode page.
   * @returns {void}
   */
  function handleWindowMessage(event) {
    const message = event.data;
    if (!message || message.source !== MESSAGE_SOURCE || message.type !== "ACCEPTED_SUBMISSION") {
      return;
    }

    // Step 2: Reject messages from other windows or mismatched origins before relaying.
    // Why: Prevents untrusted frames or third-party scripts from spoofing extension sync events.
    if (event.source !== globalScope) {
      console.log("[LeetRevise] Relay ignored message from mismatched window source");
      return;
    }
    if (event.origin !== globalScope.location?.origin) {
      console.log("[LeetRevise] Relay ignored message from origin:", event.origin);
      return;
    }

    // Step 3: Relay the accepted submission payload to background.js outside page CSP rules.
    // Why: Background service worker performs authenticated fetch() to the FastAPI backend.
    const submissionId = String(message.payload?.submission_id || "");
    console.log("[LeetRevise] Relaying Accepted submission:", submissionId);
    chrome.runtime.sendMessage(
      {
        type: "ACCEPTED_SUBMISSION",
        payload: message.payload,
      },
      (response) => {
        if (chrome.runtime.lastError) {
          console.log("[LeetRevise] Relay error:", chrome.runtime.lastError.message);
          return;
        }
        if (response && !response.ok && response.error) {
          console.log("[LeetRevise] Sync notice:", response.error);
        }
      }
    );
  }

  globalScope.addEventListener("message", handleWindowMessage);
  console.log("[LeetRevise] Relay active");
})(globalThis);
