import assert from "node:assert/strict";
import { verify as verifySignature } from "node:crypto";
import test from "node:test";

import { clearAccessTokenCache, clearJwksCache } from "../src/auth.js";
import { toServiceAccountSecretName } from "../src/db.js";
import { createRequestHandler } from "../src/index.js";
import {
  createJwksFetchMock,
  createRsaTestKeyPair,
  createTestD1Database,
  makeServiceAccountJson,
  signTestJwt,
} from "./helpers/d1-sqlite.js";

const CENTRAL_PROJECT_ID = "gazelle-6c0d4";
const ADMIN_API_KEY = "test-admin-secret-token";
const SYNC_API_KEY = "test-sync-secret-token";
const NOW_MS = Date.UTC(2026, 11, 25, 6, 30, 0);
const NOW_SEC = Math.floor(NOW_MS / 1000);

function makeTestHarness() {
  clearJwksCache();
  const db = createTestD1Database();
  const authKey = createRsaTestKeyPair();
  const shardKeyA = createRsaTestKeyPair();
  const shardKeyB = createRsaTestKeyPair();
  const jwks = createJwksFetchMock({ "auth-kid": authKey.publicJwk });
  const logs = [];

  const env = {
    DB: db,
    CENTRAL_FIREBASE_PROJECT_ID: CENTRAL_PROJECT_ID,
    ADMIN_API_KEY,
    SYNC_API_KEY,
    DEFAULT_MAX_CAPACITY: "2",
    ALLOWED_ORIGINS: "https://admin.example.com",
    [toServiceAccountSecretName("shard-alpha")]: makeServiceAccountJson(
      "shard-alpha",
      shardKeyA
    ),
    [toServiceAccountSecretName("shard-beta")]: makeServiceAccountJson(
      "shard-beta",
      shardKeyB
    ),
  };

  const handle = createRequestHandler({
    nowMs: NOW_MS,
    fetchImpl: jwks.fetchImpl,
    logger: (level, fields) => logs.push({ level, ...fields }),
  });

  const makeUserToken = (uid) =>
    signTestJwt(
      { alg: "RS256", typ: "JWT", kid: "auth-kid" },
      {
        iss: `https://securetoken.google.com/${CENTRAL_PROJECT_ID}`,
        aud: CENTRAL_PROJECT_ID,
        sub: uid,
        iat: NOW_SEC - 10,
        exp: NOW_SEC + 3600,
        auth_time: NOW_SEC - 10,
      },
      authKey.privatePem
    );

  return { db, env, handle, logs, makeUserToken, shardKeys: { "shard-alpha": shardKeyA, "shard-beta": shardKeyB } };
}

test("end-to-end HTTP lifecycle: health, admin register, allocate, sticky repeat, custom token verification, and zero secret leaks", async () => {
  const { db, env, handle, logs, makeUserToken, shardKeys } = makeTestHarness();

  const healthRes = await handle(new Request("https://allocator.example.com/health"), env);
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers.get("Cache-Control"), "no-store");
  assert.equal(healthRes.headers.get("X-Content-Type-Options"), "nosniff");

  const registerRes = await handle(
    new Request("https://allocator.example.com/v1/admin/projects/register", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ADMIN_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        projects: [
          {
            project_id: "shard-alpha",
            database_url: "https://shard-alpha-default-rtdb.asia-southeast1.firebasedatabase.app",
            api_key: "alpha-api-key",
          },
          {
            project_id: "shard-beta",
            database_url: "https://shard-beta-default-rtdb.asia-southeast1.firebasedatabase.app",
            api_key: "beta-api-key",
          },
        ],
      }),
    }),
    env
  );
  assert.equal(registerRes.status, 200);
  const registerJson = await registerRes.json();
  assert.equal(registerJson.created, 2);

  const userToken = await makeUserToken("mobile-user-1");

  const meBefore = await handle(
    new Request("https://allocator.example.com/v1/allocations/me", {
      headers: { Authorization: `Bearer ${userToken}` },
    }),
    env
  );
  assert.equal(meBefore.status, 404);

  const allocFirstRes = await handle(
    new Request("https://allocator.example.com/v1/allocations", {
      method: "POST",
      headers: { Authorization: `Bearer ${userToken}` },
    }),
    env
  );
  assert.equal(allocFirstRes.status, 201);
  const allocFirst = await allocFirstRes.json();
  assert.equal(allocFirst.is_new_assignment, true);
  assert.equal(allocFirst.uid, "mobile-user-1");
  assert.equal(allocFirst.firebase_config.project_id, allocFirst.project_id);

  // Verify the minted custom token cryptographically against the assigned shard's public key.
  const [h, p, s] = allocFirst.custom_token.split(".");
  const customClaims = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
  assert.equal(customClaims.uid, "mobile-user-1");
  assert.equal(
    verifySignature(
      "RSA-SHA256",
      Buffer.from(`${h}.${p}`),
      shardKeys[allocFirst.project_id].publicKey,
      Buffer.from(s, "base64url")
    ),
    true
  );

  // Repeat allocation returns 200 and same sticky project.
  const allocSecondRes = await handle(
    new Request("https://allocator.example.com/v1/allocations", {
      method: "POST",
      headers: { Authorization: `Bearer ${userToken}` },
    }),
    env
  );
  assert.equal(allocSecondRes.status, 200);
  const allocSecond = await allocSecondRes.json();
  assert.equal(allocSecond.is_new_assignment, false);
  assert.equal(allocSecond.project_id, allocFirst.project_id);

  const meAfter = await handle(
    new Request("https://allocator.example.com/v1/allocations/me", {
      headers: { Authorization: `Bearer ${userToken}` },
    }),
    env
  );
  assert.equal(meAfter.status, 200);

  // Structured logs must never contain raw tokens, admin key, or private keys.
  const serializedLogs = JSON.stringify(logs);
  assert.equal(serializedLogs.includes(ADMIN_API_KEY), false);
  assert.equal(serializedLogs.includes(userToken), false);
  assert.equal(serializedLogs.includes(allocFirst.custom_token), false);
  assert.equal(serializedLogs.includes("PRIVATE KEY"), false);
  db.close();
});

test("HTTP router enforces auth, method, content-type, payload size, encoding, and CORS rules", async () => {
  const { db, env, handle } = makeTestHarness();

  const missingAuth = await handle(
    new Request("https://allocator.example.com/v1/allocations", { method: "POST" }),
    env
  );
  assert.equal(missingAuth.status, 401);

  const wrongAdmin = await handle(
    new Request("https://allocator.example.com/v1/admin/projects", {
      headers: { Authorization: "Bearer nope" },
    }),
    env
  );
  assert.equal(wrongAdmin.status, 401);

  const wrongMethod = await handle(
    new Request("https://allocator.example.com/v1/allocations", { method: "GET" }),
    env
  );
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("Allow"), "POST");

  const notFound = await handle(
    new Request("https://allocator.example.com/v1/does-not-exist"),
    env
  );
  assert.equal(notFound.status, 404);

  const badEncoding = await handle(
    new Request("https://allocator.example.com/v1/admin/projects/%E0%A4%A", {
      headers: { Authorization: `Bearer ${ADMIN_API_KEY}` },
    }),
    env
  );
  assert.equal(badEncoding.status, 400);

  const badMediaType = await handle(
    new Request("https://allocator.example.com/v1/admin/projects", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ADMIN_API_KEY}`,
        "Content-Type": "text/plain",
      },
      body: "{}",
    }),
    env
  );
  assert.equal(badMediaType.status, 415);

  const oversized = await handle(
    new Request("https://allocator.example.com/v1/admin/projects", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ADMIN_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ notes: "x".repeat(20_000) }),
    }),
    env
  );
  assert.equal(oversized.status, 413);

  const allowedCors = await handle(
    new Request("https://allocator.example.com/v1/admin/projects", {
      method: "OPTIONS",
      headers: { Origin: "https://admin.example.com" },
    }),
    env
  );
  assert.equal(allowedCors.status, 204);
  assert.equal(
    allowedCors.headers.get("Access-Control-Allow-Origin"),
    "https://admin.example.com"
  );

  const deniedCors = await handle(
    new Request("https://allocator.example.com/v1/admin/projects", {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example.com" },
    }),
    env
  );
  assert.equal(deniedCors.headers.get("Access-Control-Allow-Origin"), null);
  db.close();
});

test("GET /v1/sync/targets enforces SYNC_API_KEY, exposes zero secrets, and includes occupied disabled shards", async () => {
  const { db, env, handle, makeUserToken } = makeTestHarness();
  const registerRes = await handle(
    new Request("https://allocator.example.com/v1/admin/projects/register", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ADMIN_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        projects: [
          {
            project_id: "shard-alpha",
            database_url: "https://shard-alpha-default-rtdb.asia-southeast1.firebasedatabase.app",
            api_key: "must-not-leak-in-sync-targets",
          },
          {
            project_id: "shard-beta",
            database_url: "https://shard-beta-default-rtdb.asia-southeast1.firebasedatabase.app",
          },
          {
            project_id: "shard-empty-disabled",
            database_url: "https://shard-empty-disabled-default-rtdb.asia-southeast1.firebasedatabase.app",
            status: "disabled",
          },
        ],
      }),
    }),
    env
  );
  assert.equal(registerRes.status, 200);

  // Assign one user (lands on shard-alpha), then disable shard-alpha.
  const token = await makeUserToken("sticky-sync-user");
  const allocRes = await handle(
    new Request("https://allocator.example.com/v1/allocations", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    }),
    env
  );
  assert.equal(allocRes.status, 201);
  const { project_id: assignedProjectId } = await allocRes.json();

  await handle(
    new Request(`https://allocator.example.com/v1/admin/projects/${assignedProjectId}/disable`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_API_KEY}` },
    }),
    env
  );

  // ADMIN_API_KEY must be rejected on sync route.
  const adminRejected = await handle(
    new Request("https://allocator.example.com/v1/sync/targets", {
      headers: { Authorization: `Bearer ${ADMIN_API_KEY}` },
    }),
    env
  );
  assert.equal(adminRejected.status, 401);

  const syncRes = await handle(
    new Request("https://allocator.example.com/v1/sync/targets", {
      headers: { Authorization: `Bearer ${SYNC_API_KEY}` },
    }),
    env
  );
  assert.equal(syncRes.status, 200);
  const syncText = await syncRes.text();
  assert.equal(syncText.includes("must-not-leak-in-sync-targets"), false);
  assert.equal(syncText.includes("FIREBASE_SA_"), false);
  assert.equal(syncText.includes("PRIVATE KEY"), false);

  const syncBody = JSON.parse(syncText);
  assert.deepEqual(
    syncBody.targets.map((t) => t.project_id),
    ["shard-alpha", "shard-beta"]
  );
  assert.deepEqual(Object.keys(syncBody.targets[0]).sort(), [
    "assigned_count",
    "database_url",
    "project_id",
    "status",
  ]);

  const allRes = await handle(
    new Request("https://allocator.example.com/v1/sync/targets?include_all=true", {
      headers: { Authorization: `Bearer ${SYNC_API_KEY}` },
    }),
    env
  );
  const allBody = await allRes.json();
  assert.deepEqual(
    allBody.targets.map((t) => t.project_id),
    ["shard-alpha", "shard-beta", "shard-empty-disabled"]
  );
  db.close();
});

test("GET /v1/sync/targets?include_tokens=true mints per-project OAuth2 tokens and isolates failures", async () => {
  clearAccessTokenCache();
  const { db, env, handle, shardKeys } = makeTestHarness();
  delete env[toServiceAccountSecretName("shard-beta")];

  await handle(
    new Request("https://allocator.example.com/v1/admin/projects/register", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ADMIN_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        projects: [
          {
            project_id: "shard-alpha",
            database_url: "https://shard-alpha-default-rtdb.asia-southeast1.firebasedatabase.app",
          },
          {
            project_id: "shard-beta",
            database_url: "https://shard-beta-default-rtdb.asia-southeast1.firebasedatabase.app",
          },
        ],
      }),
    }),
    env
  );

  let oauthCalls = 0;
  const tokenHandle = createRequestHandler({
    nowMs: NOW_MS,
    logger: () => {},
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://oauth2.googleapis.com/token");
      oauthCalls += 1;
      const params = new URLSearchParams(init.body);
      const [h, p, s] = params.get("assertion").split(".");
      assert.equal(
        verifySignature(
          "RSA-SHA256",
          Buffer.from(`${h}.${p}`),
          shardKeys["shard-alpha"].publicKey,
          Buffer.from(s, "base64url")
        ),
        true
      );
      return new Response(
        JSON.stringify({ access_token: "ya29.alpha_only", expires_in: 3600 }),
        { status: 200 }
      );
    },
  });

  const res = await tokenHandle(
    new Request("https://allocator.example.com/v1/sync/targets?include_tokens=true", {
      headers: { Authorization: `Bearer ${SYNC_API_KEY}` },
    }),
    env
  );
  assert.equal(res.status, 200);
  const raw = await res.text();
  assert.equal(raw.includes("PRIVATE KEY"), false);
  assert.equal(raw.includes("FIREBASE_SA_"), false);

  const body = JSON.parse(raw);
  assert.equal(oauthCalls, 1);
  assert.equal(body.targets[0].project_id, "shard-alpha");
  assert.equal(body.targets[0].access_token, "ya29.alpha_only");
  assert.equal(body.targets[0].access_token_expires_in, 3600);
  assert.equal(body.targets[1].project_id, "shard-beta");
  assert.equal(body.targets[1].access_token, undefined);
  assert.match(body.targets[1].token_error, /not provisioned/i);
  db.close();
});
