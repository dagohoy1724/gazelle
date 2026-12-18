import assert from "node:assert/strict";
import test from "node:test";

import worker, { buildDispatchConfig, dispatchWorkflow } from "../src/index.js";

const BASE_ENV = {
  GITHUB_TOKEN: "github_pat_test",
  GITHUB_OWNER: "dagohoy1724",
  GITHUB_REPO: "gazelle",
  GITHUB_WORKFLOW_ID: "scrape.yml",
  GITHUB_REF: "main",
  SCRAPE_SOURCE: "all",
  SCRAPE_FEED: "",
  SCRAPE_FORMAT: "json",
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
