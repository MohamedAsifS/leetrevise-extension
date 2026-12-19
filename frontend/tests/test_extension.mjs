import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { API_BASE_URL, ENV, resolveApiBaseUrl } from "../LeetRevise/config.js";
import {
  chooseInitialRepo,
  computeDifficultyWidths,
  formatRelativeTime,
  formatSubmissionTitle,
  mergeSubmissionDisplay,
  resolveTabState,
} from "../LeetRevise/popup.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_DIR = path.resolve(__dirname, "../LeetRevise");


function makeJwtWithExp(expSeconds) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub: "1", exp: expSeconds })).toString("base64url");
  return `${header}.${payload}.sig`;
}


function createJsonResponse(ok, status, body) {
  return {
    ok,
    status,
    json: async () => body,
    clone() {
      return {
        ok,
        status,
        json: async () => JSON.parse(JSON.stringify(body)),
      };
    },
  };
}


function loadInterceptorHarness({ checkHandlers, graphqlHandler, xhrHandlers = null }) {
  const postedMessages = [];
  const sentRequests = [];
  const originalResponses = new WeakSet();

  class MockXMLHttpRequest {
    constructor() {
      this._listeners = {};
      this.status = 0;
      this.responseType = "";
      this.responseText = "";
      this.response = null;
      this.responseURL = "";
    }
    open(method, url) {
      this._method = method;
      this._url = url;
    }
    addEventListener(type, fn) {
      if (!this._listeners[type]) this._listeners[type] = [];
      this._listeners[type].push(fn);
    }
    async send() {
      if (!xhrHandlers) return;
      const res = await xhrHandlers(this._url);
      this.status = res.status;
      this.responseURL = res.responseURL || this._url;
      this.responseText = res.responseText;
      this.response = res.response ?? res.responseText;
      for (const fn of this._listeners.load || []) {
        fn.call(this);
      }
    }
  }

  const originalFetch = async (resource, init = {}) => {
    const url = typeof resource === "string" ? resource : resource?.url || "";
    sentRequests.push({ url, init });

    if (url.includes("/graphql")) {
      const resp = await graphqlHandler(JSON.parse(init.body));
      originalResponses.add(resp);
      return resp;
    }

    const resp = await checkHandlers(url);
    originalResponses.add(resp);
    return resp;
  };

  const sandbox = {
    URL,
    Request: class MockRequest {
      constructor(url) {
        this.url = url;
      }
    },
    Set,
    WeakMap,
    XMLHttpRequest: MockXMLHttpRequest,
    console: { log: () => {} },
    document: { cookie: "csrftoken=csrf-secret-value; other=1" },
    location: { origin: "https://leetcode.com" },
    fetch: originalFetch,
    postMessage: (data, origin) => postedMessages.push({ data, origin }),
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;

  const code = fs.readFileSync(path.join(EXT_DIR, "interceptor.js"), "utf8");
  vm.runInNewContext(code, sandbox);

  return { sandbox, postedMessages, sentRequests, originalResponses, MockXMLHttpRequest };
}


function loadBackgroundHarness({ fetchImpl, openTabs = [], launchWebAuthFlowImpl = null }) {
  const localStore = {
    access: makeJwtWithExp(Math.floor(Date.now() / 1000) + 3600),
    refresh: "refresh-secret-token",
    repo: "asif/leetcode",
  };
  const sessionStore = {};
  const listeners = [];
  const installedListeners = [];
  const executedScripts = [];
  const logLines = [];

  const sandbox = {
    AbortController,
    setTimeout,
    clearTimeout,
    URL,
    Set,
    API_BASE_URL,
    atob: (b64) => Buffer.from(b64, "base64").toString("binary"),
    console: {
      log: (...args) => logLines.push(args.map(String).join(" ")),
    },
    fetch: fetchImpl,
    chrome: {
      identity: {
        getRedirectURL: () => "https://dodmlbiplecabpodpggagoeaigpklgpf.chromiumapp.org/",
        launchWebAuthFlow: (details, cb) => {
          if (launchWebAuthFlowImpl) {
            launchWebAuthFlowImpl(details, cb);
            return;
          }
          cb(null);
        },
      },
      runtime: {
        onMessage: {
          addListener: (fn) => listeners.push(fn),
        },
        onInstalled: {
          addListener: (fn) => installedListeners.push(fn),
        },
        onStartup: {
          addListener: () => {},
        },
        lastError: null,
      },
      tabs: {
        query: async () => openTabs,
      },
      scripting: {
        executeScript: async (details) => executedScripts.push(details),
      },
      storage: {
        local: {
          get: (keys, cb) => {
            const snapshot = { ...localStore };
            if (typeof cb === "function") {
              cb(snapshot);
              return;
            }
            return Promise.resolve(snapshot);
          },
          set: (obj, cb) => {
            Object.assign(localStore, obj);
            if (typeof cb === "function") {
              cb();
              return;
            }
            return Promise.resolve();
          },
          remove: (keys, cb) => {
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) {
              delete localStore[k];
            }
            if (typeof cb === "function") {
              cb();
              return;
            }
            return Promise.resolve();
          },
        },
        session: {
          get: async () => ({ ...sessionStore }),
          set: async (obj) => Object.assign(sessionStore, obj),
          remove: async (keys) => {
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) {
              delete sessionStore[k];
            }
          },
        },
      },
      cookies: {
        get: ({ name }, cb) => {
          if (name === "LEETCODE_SESSION") {
            cb({ value: "lc-session-secret" });
          } else {
            cb({ value: "csrf-secret" });
          }
        },
      },
    },
  };
  sandbox.globalThis = sandbox;

  const rawCode = fs.readFileSync(path.join(EXT_DIR, "background.js"), "utf8");
  const code = rawCode.replace(/^import\s+\{\s*API_BASE_URL\s*\}\s+from\s+"\.\/config\.js";/m, "");
  vm.runInNewContext(code, sandbox);

  async function sendRuntimeMessage(message) {
    return new Promise((resolve) => {
      for (const listener of listeners) {
        const isAsync = listener(message, {}, resolve);
        if (isAsync) {
          return;
        }
      }
      resolve(null);
    });
  }

  return {
    sendRuntimeMessage,
    installedListeners,
    executedScripts,
    sessionStore,
    localStore,
    logLines,
  };
}


test("interceptor ignores non-Accepted/RunCode and preserves original Response", async () => {
  let graphqlCalls = 0;
  const harness = loadInterceptorHarness({
    checkHandlers: async (url) => {
      if (url.includes("runcode_")) {
        return createJsonResponse(true, 200, { state: "SUCCESS", status_msg: "Accepted" });
      }
      if (url.includes("111111")) {
        return createJsonResponse(true, 200, { state: "PENDING" });
      }
      return createJsonResponse(true, 200, {
        state: "SUCCESS",
        status_code: 11,
        status_msg: "Wrong Answer",
      });
    },
    graphqlHandler: async () => {
      graphqlCalls++;
      return createJsonResponse(true, 200, {});
    },
  });

  const r1 = await harness.sandbox.fetch("https://leetcode.com/submissions/detail/runcode_9/v2/check/");
  const r2 = await harness.sandbox.fetch("https://leetcode.com/submissions/detail/111111/v2/check/");
  const r3 = await harness.sandbox.fetch("https://leetcode.com/submissions/detail/222222/v2/check/");
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(harness.originalResponses.has(r1), true);
  assert.equal(harness.originalResponses.has(r2), true);
  assert.equal(harness.originalResponses.has(r3), true);
  assert.equal(graphqlCalls, 0);
  assert.equal(harness.postedMessages.length, 0);
});


test("interceptor uses submissionIdV2 string ID and clears in-flight on GraphQL failure", async () => {
  let failNextGraphql = true;
  const graphqlBodies = [];

  const harness = loadInterceptorHarness({
    checkHandlers: async () =>
      createJsonResponse(true, 200, {
        state: "SUCCESS",
        status_code: 10,
        status_msg: "Accepted",
      }),
    graphqlHandler: async (body) => {
      graphqlBodies.push(body);
      if (failNextGraphql) {
        failNextGraphql = false;
        return createJsonResponse(true, 200, { errors: [{ message: "Temporary error" }] });
      }
      return createJsonResponse(true, 200, {
        data: {
          submissionDetails: {
            id: "2218539676",
            statusCode: 10,
            runtimeDisplay: "4 ms",
            memoryDisplay: "18.2 MB",
            code: "print(1)",
            runtimePercentile: 95.1,
            lang: { name: "python3", verboseName: "Python3" },
            question: {
              questionId: "1",
              questionFrontendId: "1",
              title: "Two Sum",
              titleSlug: "two-sum",
              content: "<p>Test</p>",
            },
          },
        },
      });
    },
  });

  // First Accepted poll fails in GraphQL -> finally must release "2218539676".
  await harness.sandbox.fetch("https://leetcode.com/submissions/detail/2218539676/v2/check/");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(harness.postedMessages.length, 0);

  // Second poll succeeds and posts string submission_id.
  await harness.sandbox.fetch("https://leetcode.com/submissions/detail/2218539676/v2/check/");
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(graphqlBodies[1].operationName, "submissionDetails");
  assert.equal(typeof graphqlBodies[1].variables.submissionId, "string");
  assert.equal(graphqlBodies[1].variables.submissionId, "2218539676");
  assert.equal(harness.postedMessages.length, 1);
  assert.equal(harness.postedMessages[0].origin, "https://leetcode.com");
  assert.equal(harness.postedMessages[0].data.payload.submission_id, "2218539676");
});


test("relay forwards only trusted MAIN world ACCEPTED_SUBMISSION messages", () => {
  const sentToBg = [];
  let messageListener = null;

  const sandbox = {
    location: { origin: "https://leetcode.com" },
    addEventListener: (name, fn) => {
      if (name === "message") messageListener = fn;
    },
    chrome: {
      runtime: {
        lastError: null,
        sendMessage: (msg, cb) => {
          sentToBg.push(msg);
          cb({ ok: true });
        },
      },
    },
    console: { log: () => {} },
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;

  const context = vm.createContext(sandbox);
  const code = fs.readFileSync(path.join(EXT_DIR, "relay.js"), "utf8");
  vm.runInContext(code, context);
  const vmGlobal = vm.runInContext("this", context);

  // Untrusted origin / wrong source ignored.
  messageListener({
    source: vmGlobal,
    origin: "https://evil.example.com",
    data: { source: "leetrevise-interceptor", type: "ACCEPTED_SUBMISSION", payload: {} },
  });
  assert.equal(sentToBg.length, 0);

  // Valid origin and source forwarded.
  messageListener({
    source: vmGlobal,
    origin: "https://leetcode.com",
    data: {
      source: "leetrevise-interceptor",
      type: "ACCEPTED_SUBMISSION",
      payload: { submission_id: "2218539676" },
    },
  });
  // Second injection into the same ISOLATED world must be a no-op (single forward).
  vm.runInContext(code, context);
  messageListener({
    source: vmGlobal,
    origin: "https://leetcode.com",
    data: {
      source: "leetrevise-interceptor",
      type: "ACCEPTED_SUBMISSION",
      payload: { submission_id: "2218539676" },
    },
  });
  assert.equal(sentToBg.length, 2);
});


test("interceptor hooks XMLHttpRequest /check/ PENDING then Accepted cleanly", async () => {
  let xhrCall = 0;
  const harness = loadInterceptorHarness({
    checkHandlers: async () => createJsonResponse(true, 200, {}),
    graphqlHandler: async () =>
      createJsonResponse(true, 200, {
        data: {
          submissionDetails: {
            id: "2218539999",
            statusCode: 10,
            runtimeDisplay: "2 ms",
            memoryDisplay: "17.1 MB",
            code: "print(2)",
            runtimePercentile: 99.0,
            lang: { name: "python3" },
            question: {
              questionFrontendId: "20",
              title: "Valid Parentheses",
              content: "<p>Valid</p>",
            },
          },
        },
      }),
    xhrHandlers: async () => {
      xhrCall++;
      if (xhrCall === 1) {
        return { status: 200, responseText: JSON.stringify({ state: "PENDING" }) };
      }
      return {
        status: 200,
        responseText: JSON.stringify({ state: "SUCCESS", status_code: 10, status_msg: "Accepted" }),
      };
    },
  });

  const xhr1 = new harness.sandbox.XMLHttpRequest();
  xhr1.open("GET", "https://leetcode.com/submissions/detail/2218539999/check/");
  await xhr1.send();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(harness.postedMessages.length, 0);

  const xhr2 = new harness.sandbox.XMLHttpRequest();
  xhr2.open("GET", "https://leetcode.com/submissions/detail/2218539999/check/");
  await xhr2.send();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(JSON.parse(xhr2.responseText).status_code, 10);
  assert.equal(harness.postedMessages.length, 1);
  assert.equal(harness.postedMessages[0].data.payload.submission_id, "2218539999");
});


test("config.js production target, anti-slop popup UI assets, and onInstalled attach", async () => {
  assert.equal(ENV, "production");
  assert.equal(API_BASE_URL, "https://leetreviseb.mohamedasifs.tech");
  assert.equal(resolveApiBaseUrl("development"), "http://localhost:8000");
  assert.throws(() => resolveApiBaseUrl("staging"));

  for (const legacyFile of [
    "axios.min.js",
    "jwt-decode.min.js",
    "vite.svg",
    "privacy.html",
    "assets/index-DGXFpLEo.js",
    "assets/index-BV4UwSpq.css",
  ]) {
    assert.equal(fs.existsSync(path.join(EXT_DIR, legacyFile)), false, `${legacyFile} removed`);
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, "manifest.json"), "utf8"));
  assert.equal(manifest.version, "1.2.0");

  const htmlText = fs.readFileSync(path.join(EXT_DIR, "index.html"), "utf8");
  assert.equal(htmlText.includes("<title>LeetRevise</title>"), true);
  assert.equal(htmlText.includes("./vendor/lottie.min.js"), true);
  assert.equal(htmlText.includes("./popup.js"), true);
  assert.equal(htmlText.includes("./popup.css"), true);
  assert.equal(
    htmlText.includes("https://mohamedasifs.github.io/LeetRevise_Privacy_Policy/PrivacyPolicy.html"),
    true,
  );
  assert.equal(htmlText.includes("tab-btn-overview"), true);
  assert.equal(htmlText.includes("tab-btn-submissions"), true);
  assert.equal(htmlText.includes("seg-easy"), true);
  assert.equal(htmlText.includes("card-surface"), false);
  assert.equal(htmlText.includes("stat-tile"), false);
  assert.equal(htmlText.includes("Encrypted OAuth"), false);
  assert.equal(htmlText.includes("MV3 Auto-Capture"), false);
  assert.equal(htmlText.includes("Push Accepted Solutions Automatically"), false);
  assert.equal(htmlText.includes("index-DGXFpLEo.js"), false);

  const lottieLib = fs.readFileSync(path.join(EXT_DIR, "vendor/lottie.min.js"), "utf8");
  assert.equal(lottieLib.includes("eval("), false);
  assert.equal(lottieLib.includes("new Function("), false);

  const catJson = JSON.parse(fs.readFileSync(path.join(EXT_DIR, "assets/cat-character.json"), "utf8"));
  const planeJson = JSON.parse(
    fs.readFileSync(path.join(EXT_DIR, "assets/paperplane-loading.json"), "utf8"),
  );
  assert.equal(Array.isArray(catJson.layers) && catJson.layers.length > 0, true);
  assert.equal(Array.isArray(planeJson.layers) && planeJson.layers.length > 0, true);

  const postedUrls = [];
  const harness = loadBackgroundHarness({
    openTabs: [{ id: 101 }],
    fetchImpl: async (url) => {
      postedUrls.push(url);
      return createJsonResponse(true, 200, { status: "uploaded", submission_id: "2218539676" });
    },
  });

  for (const fn of harness.installedListeners) {
    fn();
  }
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(harness.executedScripts.length, 2);
  assert.equal(harness.executedScripts[0].files[0], "relay.js");
  assert.equal(harness.executedScripts[0].world, "ISOLATED");
  assert.equal(harness.executedScripts[1].files[0], "interceptor.js");
  assert.equal(harness.executedScripts[1].world, "MAIN");

  const res = await harness.sendRuntimeMessage({
    type: "ACCEPTED_SUBMISSION",
    payload: { submission_id: "2218539676", title: "Two Sum", lang: "python3", code: "x" },
  });
  assert.equal(res.ok, true);
  assert.equal(postedUrls[0], "https://leetreviseb.mohamedasifs.tech/datas");
});


test("background clears inFlight in finally, retries failures, and marks seen only on 200", async () => {
  let attempt = 0;
  const postedPayloads = [];

  const harness = loadBackgroundHarness({
    fetchImpl: async (url, init) => {
      attempt++;
      postedPayloads.push(JSON.parse(init.body));
      if (attempt === 1) {
        return createJsonResponse(false, 502, { detail: "Temporary upstream failure" });
      }
      return createJsonResponse(true, 200, {
        status: "uploaded",
        submission_id: "2218539676",
        message: "success",
      });
    },
  });

  // Attempt 1 fails with 502 -> must NOT mark seenSubmissionIds, clears inFlight, records failed lastSubmission.
  const firstRes = await harness.sendRuntimeMessage({
    type: "ACCEPTED_SUBMISSION",
    payload: { submission_id: "2218539676", title: "Two Sum", lang: "python3", code: "x" },
  });
  assert.equal(firstRes.ok, false);
  assert.equal(harness.sessionStore.seenSubmissionIds, undefined);
  assert.ok(harness.localStore.lastSubmission);
  assert.equal(harness.localStore.lastSubmission.submission_id, "2218539676");
  assert.equal("code" in harness.localStore.lastSubmission, false);

  // Attempt 2 retries cleanly and marks seenSubmissionIds after 200 confirmation.
  const secondRes = await harness.sendRuntimeMessage({
    type: "ACCEPTED_SUBMISSION",
    payload: { submission_id: "2218539676", title: "Two Sum", lang: "python3", code: "x" },
  });
  assert.equal(secondRes.ok, true);
  assert.deepEqual(Array.from(harness.sessionStore.seenSubmissionIds), ["2218539676"]);
  assert.equal(typeof postedPayloads[1].submission_id, "string");
  assert.equal(postedPayloads[1].submission_id, "2218539676");
  assert.equal(harness.localStore.lastSubmission.submission_id, "2218539676");
  assert.equal("code" in harness.localStore.lastSubmission, false);
  const serializedLast = JSON.stringify(harness.localStore.lastSubmission);
  assert.equal(serializedLast.includes(harness.localStore.access), false);
  assert.equal(serializedLast.includes("lc-session-secret"), false);

  // Attempt 3 is skipped locally without another fetch because seenSubmissionIds contains it.
  const thirdRes = await harness.sendRuntimeMessage({
    type: "ACCEPTED_SUBMISSION",
    payload: { submission_id: "2218539676", title: "Two Sum", lang: "python3", code: "x" },
  });
  assert.equal(thirdRes.ok, true);
  assert.equal(thirdRes.result.status, "duplicate");
  assert.equal(attempt, 2);

  // Ensure sanitized logs contain no tokens or cookies.
  const joinedLogs = harness.logLines.join("\n");
  assert.equal(joinedLogs.includes(harness.localStore.access), false);
  assert.equal(joinedLogs.includes("lc-session-secret"), false);

  // Ensure SIGN_OUT calls /accounts/logout/ and clears storage keys without throwing.
  const signOutRes = await harness.sendRuntimeMessage({ type: "SIGN_OUT" });
  assert.equal(signOutRes.ok, true);
  assert.equal(harness.localStore.access, undefined);
  assert.equal(harness.localStore.refresh, undefined);
  assert.equal(harness.localStore.repo, undefined);
  assert.equal(harness.localStore.lastSubmission, undefined);
  assert.equal(harness.sessionStore.seenSubmissionIds, undefined);

  // Verify ToCheck when signed out returns null cleanly without throwing in tokenValidator().
  const checkAfterLogout = await harness.sendRuntimeMessage({ type: "ToCheck" });
  assert.equal(checkAfterLogout, null);
});


test("background OAuth Need_Token passes getRedirectURL(), logs out, and surfaces errors", async () => {
  const oauthUrls = [];
  const logoutCalls = [];
  const freshAccess = makeJwtWithExp(Math.floor(Date.now() / 1000) + 3600);

  const okHarness = loadBackgroundHarness({
    fetchImpl: async (url, init) => {
      if (url.endsWith("/accounts/logout/")) {
        logoutCalls.push(JSON.parse(init.body));
        return createJsonResponse(true, 200, { ok: true });
      }
      return createJsonResponse(true, 200, {});
    },
    launchWebAuthFlowImpl: (details, cb) => {
      oauthUrls.push(details.url);
      cb(
        `https://dodmlbiplecabpodpggagoeaigpklgpf.chromiumapp.org/?access=${encodeURIComponent(
          freshAccess,
        )}&refresh=fresh-refresh-jwt`,
      );
    },
  });

  // Start signed out.
  delete okHarness.localStore.access;
  delete okHarness.localStore.refresh;
  assert.equal(await okHarness.sendRuntimeMessage({ type: "ToCheck" }), null);

  const loginRes = await okHarness.sendRuntimeMessage({ type: "Need_Token" });
  assert.equal(loginRes.data, true);
  assert.equal(loginRes.error, null);
  assert.equal(
    oauthUrls[0],
    "https://leetreviseb.mohamedasifs.tech/accounts/github/login/?redirect_uri=https%3A%2F%2Fdodmlbiplecabpodpggagoeaigpklgpf.chromiumapp.org%2F",
  );
  assert.equal(okHarness.localStore.access, freshAccess);
  assert.equal(okHarness.localStore.refresh, "fresh-refresh-jwt");

  const signOutRes = await okHarness.sendRuntimeMessage({ type: "SIGN_OUT" });
  assert.equal(signOutRes.ok, true);
  assert.equal(logoutCalls.length, 1);
  assert.equal(logoutCalls[0].refresh, "fresh-refresh-jwt");

  // Error callback propagates exact message cleanly instead of crashing in tokenValidator.
  const errHarness = loadBackgroundHarness({
    fetchImpl: async () => createJsonResponse(false, 401, { detail: "Invalid refresh" }),
    launchWebAuthFlowImpl: (_details, cb) => {
      cb("https://dodmlbiplecabpodpggagoeaigpklgpf.chromiumapp.org/?error=InvalidOAuthState");
    },
  });
  const errRes = await errHarness.sendRuntimeMessage({ type: "Need_Token" });
  assert.equal(errRes.data, false);
  assert.equal(errRes.error, "OAuth failed: InvalidOAuthState");
});


test("popup helper functions choose repo, switch tabs, compute bars, format metadata, and merge history", () => {
  assert.deepEqual(computeDifficultyWidths(0, 0, 0), {
    total: 0,
    easyPct: 0,
    mediumPct: 0,
    hardPct: 0,
  });
  assert.deepEqual(computeDifficultyWidths(50, 30, 20), {
    total: 100,
    easyPct: 50,
    mediumPct: 30,
    hardPct: 20,
  });

  assert.deepEqual(resolveTabState("overview"), {
    activeTab: "overview",
    showOverview: true,
    showSubmissions: false,
  });
  assert.deepEqual(resolveTabState("submissions"), {
    activeTab: "submissions",
    showOverview: false,
    showSubmissions: true,
  });

  assert.deepEqual(
    chooseInitialRepo(["alice/one", "alice/two"], "alice/two", "alice/one"),
    { repo: "alice/two", source: "backend" },
  );
  assert.deepEqual(
    chooseInitialRepo(["alice/one", "alice/two"], "alice/gone", "alice/one"),
    { repo: "alice/one", source: "local" },
  );
  assert.deepEqual(
    chooseInitialRepo(["alice/one", "alice/two"], null, null),
    { repo: "alice/one", source: "auto" },
  );
  assert.deepEqual(
    chooseInitialRepo([], "alice/one", "alice/one"),
    { repo: "", source: "none" },
  );

  const baseNow = Date.UTC(2026, 11, 16, 12, 0, 0);
  assert.equal(formatRelativeTime(new Date(baseNow - 15 * 1000).toISOString(), baseNow), "Just now");
  assert.equal(formatRelativeTime(new Date(baseNow - 5 * 60 * 1000).toISOString(), baseNow), "5m ago");
  assert.equal(formatRelativeTime(new Date(baseNow - 2 * 3600 * 1000).toISOString(), baseNow), "2h ago");
  assert.equal(formatRelativeTime(new Date(baseNow - 3 * 86400 * 1000).toISOString(), baseNow), "3d ago");

  assert.equal(
    formatSubmissionTitle({ question_frontend_id: "20", title: "Valid Parentheses", submission_id: "9" }),
    "#20 · Valid Parentheses",
  );
  assert.equal(
    formatSubmissionTitle({ title: "Two Sum", submission_id: "9" }),
    "Two Sum",
  );
  assert.equal(
    formatSubmissionTitle({ submission_id: "999" }),
    "Submission #999",
  );

  const mergedBackend = mergeSubmissionDisplay(
    [
      { submission_id: "200", status: "uploaded", synced_at: "2026-12-16T12:00:00Z", title: "Two Sum" },
      { submission_id: "199", status: "uploaded", synced_at: "2026-12-16T11:00:00Z", title: "3Sum" },
    ],
    { submission_id: "199", status: "uploaded", synced_at: "2026-12-16T11:00:00Z", title: "3Sum" },
  );
  assert.equal(mergedBackend.latest.submission_id, "200");
  assert.equal(mergedBackend.history.length, 2);

  const mergedLocalFailure = mergeSubmissionDisplay(
    [{ submission_id: "200", status: "uploaded", synced_at: "2026-12-16T11:00:00Z", title: "Two Sum" }],
    { submission_id: "201", status: "failed", synced_at: "2026-12-16T12:05:00Z", title: "Valid Parentheses" },
  );
  assert.equal(mergedLocalFailure.latest.submission_id, "201");
  assert.equal(mergedLocalFailure.latest.status, "failed");
});
