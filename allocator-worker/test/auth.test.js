import assert from "node:assert/strict";
import { verify as verifySignature } from "node:crypto";
import test from "node:test";

import {
  clearAccessTokenCache,
  clearJwksCache,
  extractBearerToken,
  getProjectAccessToken,
  IDENTITY_TOOLKIT_AUD,
  mintFirebaseCustomToken,
  parseProjectServiceAccount,
  requireAdminAuth,
  requireSyncAuth,
  verifyFirebaseIdToken,
} from "../src/auth.js";
import {
  createJwksFetchMock,
  createRsaTestKeyPair,
  makeServiceAccountJson,
  signTestJwt,
} from "./helpers/d1-sqlite.js";

const CENTRAL_PROJECT_ID = "gazelle-central";
const NOW_MS = Date.UTC(2026, 11, 25, 6, 0, 0);
const NOW_SEC = Math.floor(NOW_MS / 1000);

function baseClaims(overrides = {}) {
  return {
    iss: `https://securetoken.google.com/${CENTRAL_PROJECT_ID}`,
    aud: CENTRAL_PROJECT_ID,
    sub: "user_123",
    iat: NOW_SEC - 60,
    exp: NOW_SEC + 3000,
    auth_time: NOW_SEC - 120,
    ...overrides,
  };
}

test("verifyFirebaseIdToken verifies valid RS256 token and caches JWKS", async () => {
  clearJwksCache();
  const keyPair = createRsaTestKeyPair();
  const jwks = createJwksFetchMock({ "kid-1": keyPair.publicJwk });
  const token = await signTestJwt(
    { alg: "RS256", typ: "JWT", kid: "kid-1" },
    baseClaims(),
    keyPair.privatePem
  );

  const first = await verifyFirebaseIdToken(token, CENTRAL_PROJECT_ID, {
    nowMs: NOW_MS,
    fetchImpl: jwks.fetchImpl,
  });
  const second = await verifyFirebaseIdToken(token, CENTRAL_PROJECT_ID, {
    nowMs: NOW_MS + 10_000,
    fetchImpl: jwks.fetchImpl,
  });

  assert.equal(first.uid, "user_123");
  assert.equal(second.uid, "user_123");
  assert.equal(jwks.getCallCount(), 1);
});

test("verifyFirebaseIdToken refreshes JWKS on rotated kid after cooldown", async () => {
  clearJwksCache();
  const oldKey = createRsaTestKeyPair();
  const newKey = createRsaTestKeyPair();

  let callCount = 0;
  const fetchImpl = async () => {
    callCount += 1;
    const keys =
      callCount === 1
        ? [{ ...oldKey.publicJwk, kid: "kid-old", alg: "RS256", use: "sig" }]
        : [{ ...newKey.publicJwk, kid: "kid-new", alg: "RS256", use: "sig" }];
    return new Response(JSON.stringify({ keys }), {
      status: 200,
      headers: { "Cache-Control": "public, max-age=3600" },
    });
  };

  const oldToken = await signTestJwt(
    { alg: "RS256", typ: "JWT", kid: "kid-old" },
    baseClaims({ sub: "u1" }),
    oldKey.privatePem
  );
  const newToken = await signTestJwt(
    { alg: "RS256", typ: "JWT", kid: "kid-new" },
    baseClaims({ sub: "u2" }),
    newKey.privatePem
  );

  await verifyFirebaseIdToken(oldToken, CENTRAL_PROJECT_ID, {
    nowMs: NOW_MS,
    fetchImpl,
  });

  // Inside 10s cooldown, unknown kid must fail without re-fetching.
  await assert.rejects(
    () =>
      verifyFirebaseIdToken(newToken, CENTRAL_PROJECT_ID, {
        nowMs: NOW_MS + 2_000,
        fetchImpl,
      }),
    (err) => err.code === "UNKNOWN_KEY_ID"
  );
  assert.equal(callCount, 1);

  // After 10s cooldown, refresh succeeds and verifies new kid.
  const verified = await verifyFirebaseIdToken(newToken, CENTRAL_PROJECT_ID, {
    nowMs: NOW_MS + 15_000,
    fetchImpl,
  });
  assert.equal(verified.uid, "u2");
  assert.equal(callCount, 2);
});

test("verifyFirebaseIdToken rejects expired, wrong audience, wrong issuer, wrong alg, and tampered signature", async () => {
  clearJwksCache();
  const keyPair = createRsaTestKeyPair();
  const jwks = createJwksFetchMock({ "kid-1": keyPair.publicJwk });

  const expired = await signTestJwt(
    { alg: "RS256", typ: "JWT", kid: "kid-1" },
    baseClaims({ exp: NOW_SEC - 10 }),
    keyPair.privatePem
  );
  await assert.rejects(
    () =>
      verifyFirebaseIdToken(expired, CENTRAL_PROJECT_ID, {
        nowMs: NOW_MS,
        fetchImpl: jwks.fetchImpl,
      }),
    (err) => err.code === "TOKEN_EXPIRED"
  );

  const wrongAud = await signTestJwt(
    { alg: "RS256", typ: "JWT", kid: "kid-1" },
    baseClaims({ aud: "other-project" }),
    keyPair.privatePem
  );
  await assert.rejects(
    () =>
      verifyFirebaseIdToken(wrongAud, CENTRAL_PROJECT_ID, {
        nowMs: NOW_MS,
        fetchImpl: jwks.fetchImpl,
      }),
    (err) => err.code === "INVALID_AUDIENCE"
  );

  const wrongIss = await signTestJwt(
    { alg: "RS256", typ: "JWT", kid: "kid-1" },
    baseClaims({ iss: "https://securetoken.google.com/other-project" }),
    keyPair.privatePem
  );
  await assert.rejects(
    () =>
      verifyFirebaseIdToken(wrongIss, CENTRAL_PROJECT_ID, {
        nowMs: NOW_MS,
        fetchImpl: jwks.fetchImpl,
      }),
    (err) => err.code === "INVALID_ISSUER"
  );

  const wrongAlg = await signTestJwt(
    { alg: "HS256", typ: "JWT", kid: "kid-1" },
    baseClaims(),
    keyPair.privatePem
  );
  await assert.rejects(
    () =>
      verifyFirebaseIdToken(wrongAlg, CENTRAL_PROJECT_ID, {
        nowMs: NOW_MS,
        fetchImpl: jwks.fetchImpl,
      }),
    (err) => err.code === "INVALID_ALGORITHM"
  );

  const valid = await signTestJwt(
    { alg: "RS256", typ: "JWT", kid: "kid-1" },
    baseClaims(),
    keyPair.privatePem
  );
  const [h, p, s] = valid.split(".");
  const tamperedPayload = Buffer.from(
    JSON.stringify(baseClaims({ sub: "attacker_uid" })),
    "utf8"
  ).toString("base64url");
  await assert.rejects(
    () =>
      verifyFirebaseIdToken(`${h}.${tamperedPayload}.${s}`, CENTRAL_PROJECT_ID, {
        nowMs: NOW_MS,
        fetchImpl: jwks.fetchImpl,
      }),
    (err) => err.code === "INVALID_SIGNATURE"
  );

  const futureIat = await signTestJwt(
    { alg: "RS256", typ: "JWT", kid: "kid-1" },
    baseClaims({ iat: NOW_SEC + 120 }),
    keyPair.privatePem
  );
  await assert.rejects(
    () =>
      verifyFirebaseIdToken(futureIat, CENTRAL_PROJECT_ID, {
        nowMs: NOW_MS,
        fetchImpl: jwks.fetchImpl,
      }),
    (err) => err.code === "TOKEN_NOT_YET_VALID"
  );
});

test("extractBearerToken and requireAdminAuth enforce strict auth checks", async () => {
  assert.throws(
    () => extractBearerToken(new Request("https://example.com")),
    (err) => err.code === "MISSING_AUTH_TOKEN"
  );
  assert.throws(
    () =>
      extractBearerToken(
        new Request("https://example.com", {
          headers: { Authorization: "Basic abc123" },
        })
      ),
    (err) => err.code === "INVALID_AUTH_HEADER"
  );

  await assert.rejects(
    () =>
      requireAdminAuth(
        new Request("https://example.com", {
          headers: { Authorization: "Bearer anything" },
        }),
        {}
      ),
    (err) => err.status === 503 && err.code === "ADMIN_AUTH_NOT_CONFIGURED"
  );

  await assert.rejects(
    () =>
      requireAdminAuth(
        new Request("https://example.com", {
          headers: { Authorization: "Bearer wrong-key" },
        }),
        { ADMIN_API_KEY: "super-secret" }
      ),
    (err) => err.status === 401 && err.code === "INVALID_ADMIN_TOKEN"
  );

  await requireAdminAuth(
    new Request("https://example.com", {
      headers: { Authorization: "Bearer super-secret" },
    }),
    { ADMIN_API_KEY: "super-secret" }
  );
});

test("requireSyncAuth fails closed, isolates from ADMIN_API_KEY, and accepts valid SYNC_API_KEY", async () => {
  await assert.rejects(
    () =>
      requireSyncAuth(
        new Request("https://example.com", {
          headers: { Authorization: "Bearer anything" },
        }),
        { ADMIN_API_KEY: "admin-key" }
      ),
    (err) => err.status === 503 && err.code === "SYNC_AUTH_NOT_CONFIGURED"
  );

  await assert.rejects(
    () =>
      requireSyncAuth(
        new Request("https://example.com", {
          headers: { Authorization: "Bearer admin-key" },
        }),
        { ADMIN_API_KEY: "admin-key", SYNC_API_KEY: "sync-key" }
      ),
    (err) => err.status === 401 && err.code === "INVALID_SYNC_TOKEN"
  );

  await requireSyncAuth(
    new Request("https://example.com", {
      headers: { Authorization: "Bearer sync-key" },
    }),
    { ADMIN_API_KEY: "admin-key", SYNC_API_KEY: "sync-key" }
  );
});

test("parseProjectServiceAccount rejects mismatched project_id and corrupted PEM", () => {
  const keyPair = createRsaTestKeyPair();
  const validJson = makeServiceAccountJson("gazelle-shard-1", keyPair);

  const parsed = parseProjectServiceAccount(validJson, "gazelle-shard-1");
  assert.equal(parsed.projectId, "gazelle-shard-1");

  assert.throws(
    () => parseProjectServiceAccount(validJson, "gazelle-shard-2"),
    /does not match/
  );

  const badPem = JSON.stringify({
    project_id: "gazelle-shard-1",
    client_email: "admin@gazelle-shard-1.iam.gserviceaccount.com",
    private_key: "-----BEGIN PRIVATE KEY-----\n%%%not-base64%%%\n-----END PRIVATE KEY-----",
  });
  assert.throws(
    () => parseProjectServiceAccount(badPem, "gazelle-shard-1"),
    /not valid base64 PEM/
  );
});

test("mintFirebaseCustomToken signs verifiable Firebase custom JWT and blocks reserved claims", async () => {
  const keyPair = createRsaTestKeyPair();
  const sa = parseProjectServiceAccount(
    makeServiceAccountJson("gazelle-shard-1", keyPair),
    "gazelle-shard-1"
  );

  const { token, expiresIn } = await mintFirebaseCustomToken(sa, "uid-abc", {
    nowMs: NOW_MS,
    claims: { tier: "pro" },
  });

  assert.equal(expiresIn, 3600);
  const [headerSeg, payloadSeg, sigSeg] = token.split(".");
  const header = JSON.parse(Buffer.from(headerSeg, "base64url").toString("utf8"));
  const claims = JSON.parse(Buffer.from(payloadSeg, "base64url").toString("utf8"));

  assert.deepEqual(header, { alg: "RS256", typ: "JWT" });
  assert.equal(claims.iss, sa.clientEmail);
  assert.equal(claims.sub, sa.clientEmail);
  assert.equal(claims.aud, IDENTITY_TOOLKIT_AUD);
  assert.equal(claims.uid, "uid-abc");
  assert.equal(claims.iat, NOW_SEC);
  assert.equal(claims.exp, NOW_SEC + 3600);
  assert.deepEqual(claims.claims, { tier: "pro" });

  const ok = verifySignature(
    "RSA-SHA256",
    Buffer.from(`${headerSeg}.${payloadSeg}`),
    keyPair.publicKey,
    Buffer.from(sigSeg, "base64url")
  );
  assert.equal(ok, true);

  await assert.rejects(
    () =>
      mintFirebaseCustomToken(sa, "uid-abc", {
        nowMs: NOW_MS,
        claims: { aud: "evil" },
      }),
    (err) => err.code === "INVALID_CUSTOM_CLAIMS"
  );
});

test("getProjectAccessToken signs RS256 OAuth2 assertion with RTDB scopes and caches token", async () => {
  clearAccessTokenCache();
  const keyPair = createRsaTestKeyPair();
  const sa = parseProjectServiceAccount(
    makeServiceAccountJson("gazelle-shard-1", keyPair),
    "gazelle-shard-1"
  );

  let exchangeCalls = 0;
  const mockFetch = async (url, init) => {
    exchangeCalls += 1;
    assert.equal(url, "https://oauth2.googleapis.com/token");
    assert.equal(init.method, "POST");
    const params = new URLSearchParams(init.body);
    assert.equal(params.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [headerSeg, payloadSeg, sigSeg] = params.get("assertion").split(".");
    const payload = JSON.parse(Buffer.from(payloadSeg, "base64url").toString("utf8"));
    assert.equal(payload.iss, sa.clientEmail);
    assert.equal(payload.aud, "https://oauth2.googleapis.com/token");
    assert.match(payload.scope, /firebase\.database/);
    assert.match(payload.scope, /userinfo\.email/);
    assert.equal(
      verifySignature(
        "RSA-SHA256",
        Buffer.from(`${headerSeg}.${payloadSeg}`),
        keyPair.publicKey,
        Buffer.from(sigSeg, "base64url")
      ),
      true
    );
    return new Response(
      JSON.stringify({ access_token: "ya29.shard_token", expires_in: 3600 }),
      { status: 200 }
    );
  };

  const first = await getProjectAccessToken(sa, { nowMs: NOW_MS, fetchImpl: mockFetch });
  const second = await getProjectAccessToken(sa, {
    nowMs: NOW_MS + 60_000,
    fetchImpl: mockFetch,
  });

  assert.equal(first.accessToken, "ya29.shard_token");
  assert.equal(first.expiresIn, 3600);
  assert.equal(second.accessToken, "ya29.shard_token");
  assert.equal(second.expiresIn, 3540);
  assert.equal(exchangeCalls, 1);
});
