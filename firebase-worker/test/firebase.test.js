import assert from "node:assert/strict";
import { generateKeyPairSync, verify as verifySignature } from "node:crypto";
import test from "node:test";

import {
  buildEarthquakesPayload,
  buildFirebaseTargetUrl,
  clearTokenCache,
  replaceEarthquakesInFirebase,
  sanitizeFirebaseKey,
} from "../src/firebase.js";

test("sanitizeFirebaseKey replaces forbidden RTDB characters", () => {
  assert.equal(sanitizeFirebaseKey("us7000abcd"), "us7000abcd");
  assert.equal(sanitizeFirebaseKey("a.b$c#d[e]f/g"), "a_b_c_d_e_f_g");
  assert.equal(sanitizeFirebaseKey("", 3), "event_3");
});

test("buildFirebaseTargetUrl normalizes path and preserves emulator query params", () => {
  assert.equal(
    buildFirebaseTargetUrl(
      "https://gazelle-default-rtdb.firebaseio.com/",
      "earthquakes",
      { print: "silent", auth: "db_secret" }
    ),
    "https://gazelle-default-rtdb.firebaseio.com/earthquakes.json?print=silent&auth=db_secret"
  );

  assert.equal(
    buildFirebaseTargetUrl(
      "http://127.0.0.1:9000/?ns=gazelle-local",
      "/live/earthquakes.json",
      { print: "silent" }
    ),
    "http://127.0.0.1:9000/live/earthquakes.json?ns=gazelle-local&print=silent"
  );
});

test("buildEarthquakesPayload keys earthquakes by ID with metadata", () => {
  const nowMs = 1_797_051_660_000;
  const payload = buildEarthquakesPayload(
    [
      { id: "us7000a", magnitude: 4.2 },
      { id: "us7000b", magnitude: 3.1 },
    ],
    { nowMs, lookbackHours: 24 }
  );

  assert.equal(payload.count, 2);
  assert.equal(payload.updated_at_ms, nowMs);
  assert.equal(payload.window_hours, 24);
  assert.equal(payload.window_start_ms, nowMs - 24 * 60 * 60 * 1000);
  assert.deepEqual(Object.keys(payload.earthquakes), ["us7000a", "us7000b"]);
});

test("replaceEarthquakesInFirebase uses PUT with database secret", async () => {
  let capturedUrl;
  let capturedInit;

  const mockFetch = async (url, init) => {
    capturedUrl = url;
    capturedInit = init;
    return new Response(null, { status: 204 });
  };

  const payload = buildEarthquakesPayload([{ id: "us1", magnitude: 4.5 }], {
    nowMs: 1_797_051_660_000,
  });

  await replaceEarthquakesInFirebase(
    {
      databaseUrl: "https://gazelle-default-rtdb.firebaseio.com",
      dbPath: "/earthquakes",
      databaseSecret: "legacy_secret",
    },
    payload,
    { fetchImpl: mockFetch }
  );

  assert.equal(
    capturedUrl,
    "https://gazelle-default-rtdb.firebaseio.com/earthquakes.json?print=silent&auth=legacy_secret"
  );
  assert.equal(capturedInit.method, "PUT");
  assert.equal(capturedInit.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(capturedInit.body), payload);
});

test("replaceEarthquakesInFirebase signs RS256 JWT and caches OAuth2 token for service account", async () => {
  clearTokenCache();
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  const serviceAccountJson = JSON.stringify({
    client_email: "sync-worker@gazelle.iam.gserviceaccount.com",
    private_key: privateKey.replace(/\n/g, "\\n"),
    token_uri: "https://oauth2.googleapis.com/token",
  });

  let tokenCalls = 0;
  let putCalls = 0;

  const mockFetch = async (url, init) => {
    if (url === "https://oauth2.googleapis.com/token") {
      tokenCalls += 1;
      const params = new URLSearchParams(init.body);
      const jwt = params.get("assertion");
      const parts = jwt.split(".");
      assert.equal(parts.length, 3);

      const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
      const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
      assert.equal(header.alg, "RS256");
      assert.equal(claims.iss, "sync-worker@gazelle.iam.gserviceaccount.com");
      assert.match(claims.scope, /firebase\.database/);

      const verified = verifySignature(
        "RSA-SHA256",
        Buffer.from(`${parts[0]}.${parts[1]}`),
        publicKey,
        Buffer.from(parts[2], "base64url")
      );
      assert.equal(verified, true);

      return new Response(
        JSON.stringify({ access_token: "ya29.mock_token", expires_in: 3600 }),
        { status: 200 }
      );
    }

    putCalls += 1;
    assert.equal(init.method, "PUT");
    assert.equal(init.headers.Authorization, "Bearer ya29.mock_token");
    return new Response(null, { status: 204 });
  };

  const config = {
    databaseUrl: "https://gazelle-default-rtdb.firebaseio.com",
    dbPath: "/earthquakes",
    serviceAccountJson,
  };
  const payload = buildEarthquakesPayload([], { nowMs: 1_797_051_660_000 });

  await replaceEarthquakesInFirebase(config, payload, {
    nowMs: 1_797_051_660_000,
    fetchImpl: mockFetch,
  });
  await replaceEarthquakesInFirebase(config, payload, {
    nowMs: 1_797_051_720_000,
    fetchImpl: mockFetch,
  });

  assert.equal(tokenCalls, 1);
  assert.equal(putCalls, 2);
});
