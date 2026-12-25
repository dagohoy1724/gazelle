import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, verify as verifySignature } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { clearTokenCache } from "../firebase.mjs";
import {
  buildSyncConfig,
  formatMarkdownSummary,
  resolveAuthMode,
  syncEarthquakes,
} from "../sync-firebase.mjs";

const CLI_PATH = fileURLToPath(new URL("../sync-firebase.mjs", import.meta.url));
const BASE_ENV = {
  TURSO_DATABASE_URL: "libsql://gazelle-db.turso.io",
  TURSO_AUTH_TOKEN: "turso_token",
  FIREBASE_DATABASE_URL: "https://gazelle-default-rtdb.firebaseio.com",
  FIREBASE_DB_PATH: "/earthquakes",
  FIREBASE_DATABASE_SECRET: "firebase_secret",
  LOOKBACK_HOURS: "24",
};

function runCli(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH], {
      env: { PATH: process.env.PATH, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

test("buildSyncConfig validates required bindings and lookback hours", () => {
  assert.throws(
    () => buildSyncConfig({ ...BASE_ENV, TURSO_DATABASE_URL: "" }),
    /TURSO_DATABASE_URL/
  );
  assert.throws(
    () => buildSyncConfig({ ...BASE_ENV, FIREBASE_DATABASE_URL: "" }),
    /FIREBASE_DATABASE_URL/
  );
  assert.throws(
    () => buildSyncConfig({ ...BASE_ENV, LOOKBACK_HOURS: "0" }),
    /LOOKBACK_HOURS/
  );
});

test("syncEarthquakes does not overwrite Firebase if Turso query fails", async () => {
  let firebaseCalled = false;

  const mockFetch = async (url) => {
    if (url.includes("turso.io")) {
      return new Response("Turso down", { status: 503 });
    }
    firebaseCalled = true;
    return new Response(null, { status: 204 });
  };

  await assert.rejects(() => syncEarthquakes(BASE_ENV, { fetchImpl: mockFetch }), /503/);
  assert.equal(firebaseCalled, false);
});

test("resolveAuthMode identifies auth strategy without exposing credentials", () => {
  assert.equal(resolveAuthMode({ serviceAccountJson: "{}" }), "service-account");
  assert.equal(resolveAuthMode({ databaseSecret: "secret" }), "database-secret");
  assert.equal(resolveAuthMode({}), "none");
});

test("formatMarkdownSummary renders sync metadata", () => {
  const markdown = formatMarkdownSummary({
    result: {
      count: 3,
      cutoffMs: Date.UTC(2026, 11, 24, 0, 0, 0),
      updatedAtIso: "2026-12-25T00:00:00.000Z",
      path: "/earthquakes",
    },
    lookbackHours: 24,
    authMode: "service-account",
  });

  assert.match(markdown, /### Firebase Earthquake Sync/);
  assert.match(markdown, /\*\*Earthquakes synced:\*\* 3/);
  assert.match(markdown, /\*\*Target path:\*\* `\/earthquakes`/);
  assert.match(markdown, /\*\*Auth mode:\*\* `service-account`/);
});

test("syncEarthquakes replaces expired Firebase RTDB entries on each run", async () => {
  const nowMs = 1_797_051_660_000;
  const hourMs = 60 * 60 * 1000;

  let tursoRows = [
    { id: "eq-old", title: "M 3.0 - Old", magnitude: 3.0, time_ms: nowMs - 23 * hourMs },
    { id: "eq-keep", title: "M 4.1 - Keep", magnitude: 4.1, time_ms: nowMs - 2 * hourMs },
    {
      id: "eq-expired",
      title: "M 5.0 - Outside 24h",
      magnitude: 5.0,
      time_ms: nowMs - 25 * hourMs,
    },
  ];
  let firebaseStore = {
    stale_key_from_before: { id: "stale_key_from_before" },
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const reqUrl = new URL(req.url, "http://127.0.0.1");

    if (req.method === "POST" && reqUrl.pathname === "/v2/pipeline") {
      const parsed = JSON.parse(rawBody);
      const cutoffMs = Number(parsed.requests[0].stmt.args[0].value);
      const matching = tursoRows.filter((row) => row.time_ms >= cutoffMs);

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          results: [
            {
              type: "ok",
              response: {
                type: "execute",
                result: {
                  cols: [
                    { name: "id" },
                    { name: "title" },
                    { name: "magnitude" },
                    { name: "time_ms" },
                  ],
                  rows: matching.map((row) => [
                    { type: "text", value: row.id },
                    { type: "text", value: row.title },
                    { type: "float", value: row.magnitude },
                    { type: "integer", value: String(row.time_ms) },
                  ]),
                },
              },
            },
            { type: "ok", response: { type: "close" } },
          ],
        })
      );
      return;
    }

    if (req.method === "PUT" && reqUrl.pathname === "/earthquakes.json") {
      assert.equal(reqUrl.searchParams.get("auth"), "local_secret");
      assert.equal(reqUrl.searchParams.get("print"), "silent");
      firebaseStore = JSON.parse(rawBody);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(404);
    res.end("Not Found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const env = {
      TURSO_DATABASE_URL: baseUrl,
      TURSO_AUTH_TOKEN: "local_turso_token",
      FIREBASE_DATABASE_URL: baseUrl,
      FIREBASE_DB_PATH: "/earthquakes",
      FIREBASE_DATABASE_SECRET: "local_secret",
      LOOKBACK_HOURS: "24",
    };

    const firstRun = await syncEarthquakes(env, { nowMs });
    assert.equal(firstRun.count, 2);
    assert.deepEqual(Object.keys(firebaseStore.earthquakes), ["eq-old", "eq-keep"]);
    assert.equal(firebaseStore.stale_key_from_before, undefined);

    const secondNowMs = nowMs + 2 * hourMs;
    tursoRows = [
      ...tursoRows,
      { id: "eq-new", title: "M 4.8 - New", magnitude: 4.8, time_ms: secondNowMs - 60_000 },
    ];

    const secondRun = await syncEarthquakes(env, { nowMs: secondNowMs });
    assert.equal(secondRun.count, 2);
    assert.deepEqual(Object.keys(firebaseStore.earthquakes), ["eq-keep", "eq-new"]);
    assert.equal(firebaseStore.earthquakes["eq-old"], undefined);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("CLI closed-loop integration: signs service-account JWT, syncs Turso to Firebase RTDB, writes step summary, and keeps secrets out of output", async () => {
  clearTokenCache();
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  const nowMs = Date.now();
  const hourMs = 60 * 60 * 1000;
  let tursoStatus = 200;
  let tokenRequestCount = 0;
  let firebasePutCount = 0;
  let storedSnapshot = null;
  let capturedAuthHeader = null;
  let capturedTargetPath = null;

  const tursoRows = [
    { id: "us_recent", title: "M 4.5 - Recent", magnitude: 4.5, time_ms: nowMs - hourMs },
    { id: "phivolcs_recent", title: "M 3.9 - PH", magnitude: 3.9, time_ms: nowMs - 2 * hourMs },
    { id: "us_expired", title: "M 5.1 - Old", magnitude: 5.1, time_ms: nowMs - 30 * hourMs },
  ];

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const reqUrl = new URL(req.url, "http://127.0.0.1");

    if (req.method === "POST" && reqUrl.pathname === "/v2/pipeline") {
      if (tursoStatus !== 200) {
        res.writeHead(tursoStatus);
        res.end("Turso unavailable");
        return;
      }
      const parsed = JSON.parse(rawBody);
      const cutoffMs = Number(parsed.requests[0].stmt.args[0].value);
      const rows = tursoRows.filter((row) => row.time_ms >= cutoffMs);

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          results: [
            {
              type: "ok",
              response: {
                type: "execute",
                result: {
                  cols: [
                    { name: "id" },
                    { name: "title" },
                    { name: "magnitude" },
                    { name: "time_ms" },
                  ],
                  rows: rows.map((row) => [
                    { type: "text", value: row.id },
                    { type: "text", value: row.title },
                    { type: "float", value: row.magnitude },
                    { type: "integer", value: String(row.time_ms) },
                  ]),
                },
              },
            },
            { type: "ok", response: { type: "close" } },
          ],
        })
      );
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/token") {
      tokenRequestCount += 1;
      const params = new URLSearchParams(rawBody);
      const jwt = params.get("assertion");
      const [headerB64, claimsB64, sigB64] = jwt.split(".");
      const valid = verifySignature(
        "RSA-SHA256",
        Buffer.from(`${headerB64}.${claimsB64}`),
        publicKey,
        Buffer.from(sigB64, "base64url")
      );
      assert.equal(valid, true);

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ access_token: "ya29.cli_test_token", expires_in: 3600 }));
      return;
    }

    if (req.method === "PUT" && reqUrl.pathname.endsWith(".json")) {
      firebasePutCount += 1;
      capturedAuthHeader = req.headers.authorization;
      capturedTargetPath = reqUrl.pathname;
      storedSnapshot = JSON.parse(rawBody);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(404);
    res.end("Not Found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const tempDir = mkdtempSync(join(tmpdir(), "gazelle-firebase-sync-"));
  const summaryPath = join(tempDir, "summary.md");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const serviceAccountJson = JSON.stringify({
    client_email: "sync-ci@gazelle.iam.gserviceaccount.com",
    private_key: privateKey,
    token_uri: `${baseUrl}/token`,
  });

  try {
    const okRun = await runCli({
      TURSO_DATABASE_URL: baseUrl,
      TURSO_AUTH_TOKEN: "super_secret_turso_tok",
      FIREBASE_DATABASE_URL: baseUrl,
      FIREBASE_DB_PATH: "/custom-earthquakes",
      FIREBASE_SERVICE_ACCOUNT_JSON: serviceAccountJson,
      LOOKBACK_HOURS: "24",
      GITHUB_STEP_SUMMARY: summaryPath,
    });

    assert.equal(okRun.code, 0, okRun.stderr);
    assert.equal(tokenRequestCount, 1);
    assert.equal(firebasePutCount, 1);
    assert.equal(capturedAuthHeader, "Bearer ya29.cli_test_token");
    assert.equal(capturedTargetPath, "/custom-earthquakes.json");
    assert.deepEqual(Object.keys(storedSnapshot.earthquakes), [
      "us_recent",
      "phivolcs_recent",
    ]);

    const summary = readFileSync(summaryPath, "utf8");
    assert.match(summary, /\*\*Earthquakes synced:\*\* 2/);
    assert.match(summary, /\*\*Target path:\*\* `\/custom-earthquakes`/);
    assert.match(summary, /\*\*Auth mode:\*\* `service-account`/);
    assert.doesNotMatch(okRun.stdout + okRun.stderr + summary, /super_secret_turso_tok/);
    assert.doesNotMatch(okRun.stdout + okRun.stderr + summary, /ya29\.cli_test_token/);
    assert.doesNotMatch(okRun.stdout + okRun.stderr + summary, /BEGIN PRIVATE KEY/);

    tursoStatus = 503;
    const failRun = await runCli({
      TURSO_DATABASE_URL: baseUrl,
      TURSO_AUTH_TOKEN: "super_secret_turso_tok",
      FIREBASE_DATABASE_URL: baseUrl,
      FIREBASE_SERVICE_ACCOUNT_JSON: serviceAccountJson,
    });

    assert.equal(failRun.code, 1);
    assert.match(failRun.stderr, /503/);
    assert.equal(firebasePutCount, 1);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});
