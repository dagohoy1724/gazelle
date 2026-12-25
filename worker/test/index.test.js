import assert from "node:assert/strict";
import test from "node:test";

import worker, {
  buildDispatchConfig,
  buildDispatchConfigs,
  buildSyncDispatchConfig,
  dispatchConfiguredWorkflows,
  dispatchWorkflow,
} from "../src/index.js";

const BASE_ENV = {
  GITHUB_TOKEN: "github_pat_test",
  GITHUB_OWNER: "dagohoy1724",
  GITHUB_REPO: "gazelle",
  GITHUB_WORKFLOW_ID: "scrape.yml",
  SYNC_WORKFLOW_ID: "sync-firebase.yml",
  GITHUB_REF: "main",
  SCRAPE_SOURCE: "all",
  SCRAPE_FEED: "",
  SCRAPE_FORMAT: "json",
  SYNC_DB_PATH: "",
  SYNC_LOOKBACK_HOURS: "",
};

test("buildDispatchConfig throws when GITHUB_TOKEN is missing", () => {
  assert.throws(
    () => buildDispatchConfig({ ...BASE_ENV, GITHUB_TOKEN: "" }),
    /GITHUB_TOKEN/
  );
});

test("dispatchWorkflow posts expected GitHub workflow_dispatch payload for all sources", async () => {
  let capturedUrl;
  let capturedInit;

  const mockFetch = async (url, init) => {
    capturedUrl = url;
    capturedInit = init;
    return new Response(null, { status: 204 });
  };

  const config = buildDispatchConfig(BASE_ENV);
  await dispatchWorkflow(config, mockFetch);

  assert.equal(
    capturedUrl,
    "https://api.github.com/repos/dagohoy1724/gazelle/actions/workflows/scrape.yml/dispatches"
  );
  assert.equal(capturedInit.method, "POST");
  assert.equal(capturedInit.headers.Authorization, "Bearer github_pat_test");
  assert.deepEqual(JSON.parse(capturedInit.body), {
    ref: "main",
    inputs: {
      source: "all",
      format: "json",
    },
  });
});

test("buildDispatchConfig includes feed when SCRAPE_FEED is configured", () => {
  const config = buildDispatchConfig({
    ...BASE_ENV,
    SCRAPE_FEED: "usgs:4.5_week,phivolcs:latest",
  });

  assert.deepEqual(config.inputs, {
    source: "all",
    format: "json",
    feed: "usgs:4.5_week,phivolcs:latest",
  });
});

test("dispatchWorkflow throws on non-2xx GitHub API response", async () => {
  const mockFetch = async () => new Response("Bad credentials", { status: 401 });
  const config = buildDispatchConfig(BASE_ENV);

  await assert.rejects(
    () => dispatchWorkflow(config, mockFetch),
    /GitHub workflow_dispatch failed \(401\): Bad credentials/
  );
});

test("fetch handler returns 404 to prevent unauthenticated triggers", async () => {
  const response = await worker.fetch();
  assert.equal(response.status, 404);
});

test("buildSyncDispatchConfig returns null when SYNC_WORKFLOW_ID is unset", () => {
  assert.equal(
    buildSyncDispatchConfig({ ...BASE_ENV, SYNC_WORKFLOW_ID: "" }),
    null
  );
});

test("buildSyncDispatchConfig validates optional SYNC_LOOKBACK_HOURS and includes non-empty inputs", () => {
  assert.throws(
    () => buildSyncDispatchConfig({ ...BASE_ENV, SYNC_LOOKBACK_HOURS: "0" }),
    /SYNC_LOOKBACK_HOURS/
  );

  const config = buildSyncDispatchConfig({
    ...BASE_ENV,
    SYNC_DB_PATH: "/earthquakes-live",
    SYNC_LOOKBACK_HOURS: "12",
  });

  assert.equal(config.workflowId, "sync-firebase.yml");
  assert.deepEqual(config.inputs, {
    db_path: "/earthquakes-live",
    lookback_hours: "12",
  });
});

test("buildDispatchConfigs includes scrape and sync workflows and omits empty inputs on dispatch", async () => {
  const configs = buildDispatchConfigs(BASE_ENV);
  assert.deepEqual(
    configs.map((c) => c.workflowId),
    ["scrape.yml", "sync-firebase.yml"]
  );

  let capturedBody;
  const mockFetch = async (_url, init) => {
    capturedBody = JSON.parse(init.body);
    return new Response(null, { status: 204 });
  };

  await dispatchWorkflow(configs[1], mockFetch);
  assert.deepEqual(capturedBody, { ref: "main" });
});

test("dispatchConfiguredWorkflows dispatches both workflows and isolates failures", async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (url.includes("scrape.yml")) {
      return new Response("Upstream error", { status: 500 });
    }
    return new Response(null, { status: 204 });
  };

  await assert.rejects(
    () => dispatchConfiguredWorkflows(BASE_ENV, { cron: "* * * * *", fetchImpl: mockFetch }),
    /scrape\.yml: GitHub workflow_dispatch failed \(500\): Upstream error/
  );

  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /\/workflows\/scrape\.yml\/dispatches$/);
  assert.match(calls[1].url, /\/workflows\/sync-firebase\.yml\/dispatches$/);
  assert.deepEqual(calls[1].body, { ref: "main" });
});
