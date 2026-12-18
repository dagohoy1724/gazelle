import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import worker, { buildSyncConfig, syncEarthquakes } from "../src/index.js";

const BASE_ENV = {
  TURSO_DATABASE_URL: "libsql://gazelle-db.turso.io",
  TURSO_AUTH_TOKEN: "turso_token",
  FIREBASE_DATABASE_URL: "https://gazelle-default-rtdb.firebaseio.com",
  FIREBASE_DB_PATH: "/earthquakes",
  FIREBASE_DATABASE_SECRET: "firebase_secret",
  LOOKBACK_HOURS: "24",
};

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

test("fetch handler returns 404 to prevent unauthenticated triggers", async () => {
  const response = await worker.fetch();
  assert.equal(response.status, 404);
});

test("closed-loop HTTP integration: replaces old Firebase RTDB values on each fetch", async () => {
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
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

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

    // Advance 2 hours: eq-old expires past 24h window and eq-new arrives.
    const secondNowMs = nowMs + 2 * hourMs;
    tursoRows = [
      ...tursoRows,
      { id: "eq-new", title: "M 4.8 - New", magnitude: 4.8, time_ms: secondNowMs - 60_000 },
    ];

    const secondRun = await syncEarthquakes(env, { nowMs: secondNowMs });
    assert.equal(secondRun.count, 2);
    assert.deepEqual(Object.keys(firebaseStore.earthquakes), ["eq-keep", "eq-new"]);
    assert.equal(firebaseStore.earthquakes["eq-old"], undefined);

    // Exercise default.scheduled directly with real-time timestamps,
    // verifying both USGS and PHIVOLCS records are synced together.
    const liveNowMs = Date.now();
    tursoRows = [
      { id: "eq-live", title: "M 4.4 - Live", magnitude: 4.4, time_ms: liveNowMs - 10_000 },
      {
        id: "phivolcs_2026_1218_090829_B1",
        title: "M 4.8 - Lubang",
        magnitude: 4.8,
        time_ms: liveNowMs - 5_000,
      },
    ];
    await worker.scheduled({ cron: "* * * * *" }, env);
    assert.equal(firebaseStore.count, 2);
    assert.deepEqual(Object.keys(firebaseStore.earthquakes), [
      "eq-live",
      "phivolcs_2026_1218_090829_B1",
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
