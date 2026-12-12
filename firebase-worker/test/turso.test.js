import assert from "node:assert/strict";
import test from "node:test";

import {
  decodeHranaValue,
  encodeHranaArg,
  fetchRecentEarthquakes,
  normalizeTursoPipelineUrl,
} from "../src/turso.js";

test("normalizeTursoPipelineUrl maps libsql/wss/ws schemes and appends /v2/pipeline", () => {
  assert.equal(
    normalizeTursoPipelineUrl("libsql://gazelle-user.turso.io"),
    "https://gazelle-user.turso.io/v2/pipeline"
  );
  assert.equal(
    normalizeTursoPipelineUrl("https://gazelle-user.turso.io/v2/pipeline/"),
    "https://gazelle-user.turso.io/v2/pipeline"
  );
  assert.equal(
    normalizeTursoPipelineUrl("ws://127.0.0.1:8080"),
    "http://127.0.0.1:8080/v2/pipeline"
  );
});

test("normalizeTursoPipelineUrl throws on invalid or empty URLs", () => {
  assert.throws(() => normalizeTursoPipelineUrl(""), /must not be empty/);
  assert.throws(() => normalizeTursoPipelineUrl("ftp://example.com"), /Unsupported/);
});

test("encodeHranaArg and decodeHranaValue handle Hrana v2 types", () => {
  assert.deepEqual(encodeHranaArg(null), { type: "null" });
  assert.deepEqual(encodeHranaArg(1797000000000), {
    type: "integer",
    value: "1797000000000",
  });
  assert.deepEqual(encodeHranaArg(4.75), { type: "float", value: 4.75 });
  assert.deepEqual(encodeHranaArg("us7000"), { type: "text", value: "us7000" });

  assert.equal(decodeHranaValue({ type: "null" }), null);
  assert.equal(
    decodeHranaValue({ type: "integer", value: "1797000000000" }),
    1797000000000
  );
  assert.equal(decodeHranaValue({ type: "float", value: 4.75 }), 4.75);
  assert.equal(decodeHranaValue({ type: "text", value: "us7000" }), "us7000");
});

test("fetchRecentEarthquakes queries 24h window and decodes rows", async () => {
  const nowMs = 1_797_051_660_000;
  const expectedCutoffMs = nowMs - 24 * 60 * 60 * 1000;
  let capturedUrl;
  let capturedInit;

  const mockFetch = async (url, init) => {
    capturedUrl = url;
    capturedInit = init;
    return new Response(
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
                  { name: "alert" },
                ],
                rows: [
                  [
                    { type: "text", value: "us7000abcd" },
                    { type: "text", value: "M 5.1 - Mindanao, Philippines" },
                    { type: "float", value: 5.1 },
                    { type: "integer", value: "1797040000000" },
                    { type: "null" },
                  ],
                ],
              },
            },
          },
          { type: "ok", response: { type: "close" } },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  const result = await fetchRecentEarthquakes(
    {
      databaseUrl: "libsql://gazelle-db.turso.io",
      authToken: "turso_secret",
    },
    { nowMs, lookbackHours: 24, fetchImpl: mockFetch }
  );

  assert.equal(capturedUrl, "https://gazelle-db.turso.io/v2/pipeline");
  assert.equal(capturedInit.method, "POST");
  assert.equal(capturedInit.headers.Authorization, "Bearer turso_secret");

  const body = JSON.parse(capturedInit.body);
  assert.match(body.requests[0].stmt.sql, /FROM earthquakes\s+WHERE time_ms >= \?/);
  assert.deepEqual(body.requests[0].stmt.args, [
    { type: "integer", value: String(expectedCutoffMs) },
  ]);

  assert.equal(result.cutoffMs, expectedCutoffMs);
  assert.deepEqual(result.earthquakes, [
    {
      id: "us7000abcd",
      title: "M 5.1 - Mindanao, Philippines",
      magnitude: 5.1,
      time_ms: 1797040000000,
      alert: null,
    },
  ]);
});

test("fetchRecentEarthquakes surfaces Turso HTTP and SQL errors", async () => {
  await assert.rejects(
    () =>
      fetchRecentEarthquakes(
        { databaseUrl: "https://gazelle-db.turso.io", authToken: null },
        {
          fetchImpl: async () => new Response("Unauthorized", { status: 401 }),
        }
      ),
    /Turso HTTP 401 \(check that TURSO_AUTH_TOKEN is set\): Unauthorized/
  );

  await assert.rejects(
    () =>
      fetchRecentEarthquakes(
        { databaseUrl: "https://gazelle-db.turso.io", authToken: "tok" },
        {
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                results: [
                  {
                    type: "error",
                    error: { code: "SQLITE_ERROR", message: "no such table: earthquakes" },
                  },
                ],
              }),
              { status: 200 }
            ),
        }
      ),
    /\[SQLITE_ERROR\] no such table: earthquakes/
  );
});
