import { AppError } from "./http.js";

export const GOOGLE_JWKS_URL =
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
export const DEFAULT_OAUTH_TOKEN_URI = "https://oauth2.googleapis.com/token";
export const FIREBASE_DATABASE_SCOPES = [
  "https://www.googleapis.com/auth/firebase.database",
  "https://www.googleapis.com/auth/userinfo.email",
].join(" ");
export const IDENTITY_TOOLKIT_AUD =
  "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit";
export const CUSTOM_TOKEN_TTL_SECONDS = 3600;
const OAUTH_TOKEN_REFRESH_BUFFER_MS = 60_000;
const OAUTH_ERROR_PREVIEW_LIMIT = 300;

const DEFAULT_CLOCK_SKEW_SECONDS = 5;
const MIN_JWKS_CACHE_MS = 60_000;
const MAX_JWKS_CACHE_MS = 3_600_000;
const DEFAULT_JWKS_CACHE_MS = 3_600_000;
const JWKS_FORCE_REFRESH_COOLDOWN_MS = 10_000;
const MAX_TOKEN_LENGTH = 16_384;
const MAX_UID_LENGTH = 128;

const RESERVED_CUSTOM_CLAIMS = new Set([
  "acr",
  "amr",
  "at_hash",
  "aud",
  "auth_time",
  "azp",
  "cnf",
  "c_hash",
  "exp",
  "firebase",
  "iat",
  "iss",
  "jti",
  "nbf",
  "nonce",
  "sub",
]);

const jwksCacheByUrl = new Map();
const accessTokenCache = new Map();

export function clearJwksCache() {
  jwksCacheByUrl.clear();
}

export function clearAccessTokenCache() {
  accessTokenCache.clear();
}

function base64UrlEncodeBytes(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlEncodeJson(obj) {
  return base64UrlEncodeBytes(new TextEncoder().encode(JSON.stringify(obj)));
}

function base64UrlDecodeBytes(segment) {
  if (typeof segment !== "string" || !/^[A-Za-z0-9_-]*$/.test(segment)) {
    throw new AppError(401, "INVALID_TOKEN", "Malformed JWT encoding.");
  }

  const padded = segment
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(segment.length / 4) * 4, "=");

  let binary;
  try {
    binary = atob(padded);
  } catch {
    throw new AppError(401, "INVALID_TOKEN", "Malformed JWT base64 payload.");
  }

  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeJwtJsonPart(segment) {
  const bytes = base64UrlDecodeBytes(segment);
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new AppError(401, "INVALID_TOKEN", "Malformed JWT JSON segment.");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AppError(401, "INVALID_TOKEN", "JWT segment must be an object.");
  }

  return parsed;
}

function pemToPkcs8Buffer(pem) {
  const body = pem
    .replace(/\\n/g, "")
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");

  if (!body) {
    throw new Error("Empty PEM key material.");
  }

  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export function extractBearerToken(request) {
  const header = request.headers.get("Authorization");
  if (!header) {
    throw new AppError(
      401,
      "MISSING_AUTH_TOKEN",
      "Authorization Bearer token is required."
    );
  }

  const parts = header.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0].toLowerCase() !== "bearer" || !parts[1]) {
    throw new AppError(
      401,
      "INVALID_AUTH_HEADER",
      "Authorization header must use the Bearer scheme."
    );
  }

  if (parts[1].length > MAX_TOKEN_LENGTH) {
    throw new AppError(401, "INVALID_TOKEN", "Bearer token exceeds max length.");
  }

  return parts[1];
}

export async function timingSafeEqualStrings(a, b) {
  const encoder = new TextEncoder();
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(String(a))),
    crypto.subtle.digest("SHA-256", encoder.encode(String(b))),
  ]);

  const bytesA = new Uint8Array(digestA);
  const bytesB = new Uint8Array(digestB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i += 1) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

async function requireConfiguredBearerSecret(
  request,
  env,
  { secretName, notConfiguredCode, invalidCode, label }
) {
  const configuredKey = env?.[secretName]?.trim();
  if (!configuredKey) {
    throw new AppError(
      503,
      notConfiguredCode,
      `${label} secret is not configured.`
    );
  }

  const presentedKey = extractBearerToken(request);
  const matches = await timingSafeEqualStrings(presentedKey, configuredKey);
  if (!matches) {
    throw new AppError(401, invalidCode, `Invalid ${label.toLowerCase()}.`);
  }
}

export async function requireAdminAuth(request, env) {
  return requireConfiguredBearerSecret(request, env, {
    secretName: "ADMIN_API_KEY",
    notConfiguredCode: "ADMIN_AUTH_NOT_CONFIGURED",
    invalidCode: "INVALID_ADMIN_TOKEN",
    label: "Admin API key",
  });
}

export async function requireSyncAuth(request, env) {
  return requireConfiguredBearerSecret(request, env, {
    secretName: "SYNC_API_KEY",
    notConfiguredCode: "SYNC_AUTH_NOT_CONFIGURED",
    invalidCode: "INVALID_SYNC_TOKEN",
    label: "Sync API key",
  });
}

function parseCacheControlMaxAgeMs(cacheControlHeader) {
  if (!cacheControlHeader) {
    return DEFAULT_JWKS_CACHE_MS;
  }

  const match = cacheControlHeader.match(/(?:^|,)\s*max-age=(\d+)/i);
  if (!match) {
    return DEFAULT_JWKS_CACHE_MS;
  }

  const rawMs = Number(match[1]) * 1000;
  return Math.min(Math.max(rawMs, MIN_JWKS_CACHE_MS), MAX_JWKS_CACHE_MS);
}

async function fetchJwksKeys(jwksUrl, { nowMs, fetchImpl }) {
  const response = await fetchImpl(jwksUrl, {
    method: "GET",
    headers: { Accept: "application/json" },
  });

  if (!response.ok) {
    throw new AppError(
      503,
      "JWKS_UNAVAILABLE",
      "Unable to fetch Firebase public signing keys."
    );
  }

  let body;
  try {
    body = await response.json();
  } catch {
    throw new AppError(
      503,
      "JWKS_UNAVAILABLE",
      "Firebase public signing keys response was not valid JSON."
    );
  }

  if (!Array.isArray(body?.keys)) {
    throw new AppError(
      503,
      "JWKS_UNAVAILABLE",
      "Firebase public signing keys response is missing keys array."
    );
  }

  const keysByKid = new Map();
  for (const jwk of body.keys) {
    if (jwk?.kid && jwk?.kty === "RSA") {
      keysByKid.set(String(jwk.kid), jwk);
    }
  }

  const ttlMs = parseCacheControlMaxAgeMs(response.headers.get("Cache-Control"));
  const entry = {
    keysByKid,
    fetchedAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
  };
  jwksCacheByUrl.set(jwksUrl, entry);
  return entry;
}

async function resolveSigningJwk(kid, jwksUrl, { nowMs, fetchImpl }) {
  let cached = jwksCacheByUrl.get(jwksUrl);
  const isFresh = cached && nowMs < cached.expiresAtMs;

  if (!isFresh) {
    cached = await fetchJwksKeys(jwksUrl, { nowMs, fetchImpl });
  }

  let jwk = cached.keysByKid.get(kid);
  if (!jwk && nowMs - cached.fetchedAtMs >= JWKS_FORCE_REFRESH_COOLDOWN_MS) {
    cached = await fetchJwksKeys(jwksUrl, { nowMs, fetchImpl });
    jwk = cached.keysByKid.get(kid);
  }

  if (!jwk) {
    throw new AppError(
      401,
      "UNKNOWN_KEY_ID",
      "Firebase ID token references an unknown signing key."
    );
  }

  return jwk;
}

function validateIdTokenClaims(
  payload,
  centralProjectId,
  { nowMs, clockSkewSeconds }
) {
  const nowSec = Math.floor(nowMs / 1000);
  const expectedIssuer = `https://securetoken.google.com/${centralProjectId}`;

  if (payload.iss !== expectedIssuer) {
    throw new AppError(401, "INVALID_ISSUER", "Invalid Firebase token issuer.");
  }

  if (payload.aud !== centralProjectId) {
    throw new AppError(
      401,
      "INVALID_AUDIENCE",
      "Invalid Firebase token audience."
    );
  }

  if (
    typeof payload.sub !== "string" ||
    !payload.sub.trim() ||
    payload.sub.length > MAX_UID_LENGTH
  ) {
    throw new AppError(401, "INVALID_SUBJECT", "Invalid Firebase token subject.");
  }

  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
    throw new AppError(401, "INVALID_EXP", "Missing or invalid exp claim.");
  }
  if (payload.exp <= nowSec - clockSkewSeconds) {
    throw new AppError(401, "TOKEN_EXPIRED", "Firebase ID token has expired.");
  }

  if (typeof payload.iat !== "number" || !Number.isFinite(payload.iat)) {
    throw new AppError(401, "INVALID_IAT", "Missing or invalid iat claim.");
  }
  if (payload.iat > nowSec + clockSkewSeconds) {
    throw new AppError(
      401,
      "TOKEN_NOT_YET_VALID",
      "Firebase ID token issued-at time is in the future."
    );
  }

  if (payload.auth_time !== undefined) {
    if (
      typeof payload.auth_time !== "number" ||
      !Number.isFinite(payload.auth_time) ||
      payload.auth_time > nowSec + clockSkewSeconds ||
      payload.auth_time > payload.exp
    ) {
      throw new AppError(
        401,
        "INVALID_AUTH_TIME",
        "Firebase ID token auth_time claim is invalid."
      );
    }
  }
}

export async function verifyFirebaseIdToken(
  token,
  centralProjectId,
  {
    nowMs = Date.now(),
    fetchImpl = fetch,
    jwksUrl = GOOGLE_JWKS_URL,
    clockSkewSeconds = DEFAULT_CLOCK_SKEW_SECONDS,
  } = {}
) {
  if (!centralProjectId || typeof centralProjectId !== "string") {
    throw new AppError(
      503,
      "CENTRAL_AUTH_NOT_CONFIGURED",
      "Central Firebase project ID is not configured."
    );
  }

  if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH) {
    throw new AppError(401, "INVALID_TOKEN", "Invalid Firebase ID token.");
  }

  const segments = token.split(".");
  if (segments.length !== 3 || segments.some((part) => !part)) {
    throw new AppError(401, "INVALID_TOKEN", "Malformed JWT structure.");
  }

  const [headerSeg, payloadSeg, signatureSeg] = segments;
  const header = decodeJwtJsonPart(headerSeg);
  if (header.alg !== "RS256") {
    throw new AppError(
      401,
      "INVALID_ALGORITHM",
      "Firebase ID token must be signed with RS256."
    );
  }
  if (typeof header.kid !== "string" || !header.kid.trim()) {
    throw new AppError(
      401,
      "MISSING_KEY_ID",
      "Firebase ID token header is missing kid."
    );
  }

  const payload = decodeJwtJsonPart(payloadSeg);
  const jwk = await resolveSigningJwk(header.kid, jwksUrl, {
    nowMs,
    fetchImpl,
  });

  let cryptoKey;
  try {
    cryptoKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );
  } catch {
    throw new AppError(
      503,
      "JWKS_UNAVAILABLE",
      "Unable to import Firebase public signing key."
    );
  }

  const signatureBytes = base64UrlDecodeBytes(signatureSeg);
  const signingInput = new TextEncoder().encode(`${headerSeg}.${payloadSeg}`);
  const verified = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    signatureBytes,
    signingInput
  );

  if (!verified) {
    throw new AppError(
      401,
      "INVALID_SIGNATURE",
      "Firebase ID token signature verification failed."
    );
  }

  validateIdTokenClaims(payload, centralProjectId.trim(), {
    nowMs,
    clockSkewSeconds,
  });

  return {
    uid: payload.sub,
    claims: payload,
  };
}

export function parseProjectServiceAccount(rawJson, expectedProjectId) {
  if (typeof rawJson !== "string" || !rawJson.trim()) {
    throw new Error("Service account secret is empty.");
  }

  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("Service account secret is not valid JSON.");
  }

  const clientEmail =
    typeof parsed?.client_email === "string" ? parsed.client_email.trim() : "";
  const privateKey =
    typeof parsed?.private_key === "string" ? parsed.private_key.trim() : "";
  const projectId =
    typeof parsed?.project_id === "string" ? parsed.project_id.trim() : "";
  const tokenUri =
    typeof parsed?.token_uri === "string" && parsed.token_uri.trim()
      ? parsed.token_uri.trim()
      : DEFAULT_OAUTH_TOKEN_URI;

  if (!clientEmail || !clientEmail.includes("@")) {
    throw new Error("Service account JSON must contain a valid client_email.");
  }

  let parsedTokenUri;
  try {
    parsedTokenUri = new URL(tokenUri);
  } catch {
    throw new Error("Service account JSON contains an invalid token_uri.");
  }
  const isLocalHttp =
    parsedTokenUri.protocol === "http:" &&
    (parsedTokenUri.hostname === "127.0.0.1" ||
      parsedTokenUri.hostname === "localhost");
  if (parsedTokenUri.protocol !== "https:" && !isLocalHttp) {
    throw new Error("Service account token_uri must use https://.");
  }

  if (!privateKey || !/BEGIN [A-Z ]*PRIVATE KEY/.test(privateKey)) {
    throw new Error("Service account JSON must contain a valid PEM private_key.");
  }

  try {
    pemToPkcs8Buffer(privateKey);
  } catch {
    throw new Error("Service account JSON private_key is not valid base64 PEM.");
  }

  if (expectedProjectId && projectId && projectId !== expectedProjectId) {
    throw new Error(
      `Service account project_id '${projectId}' does not match expected '${expectedProjectId}'.`
    );
  }

  return {
    clientEmail,
    privateKey,
    projectId: projectId || expectedProjectId || null,
    tokenUri: parsedTokenUri.toString(),
  };
}

export function hasValidServiceAccountSecret(env, projectId, secretName) {
  const raw = env?.[secretName];
  if (typeof raw !== "string" || !raw.trim()) {
    return false;
  }

  try {
    parseProjectServiceAccount(raw, projectId);
    return true;
  } catch {
    return false;
  }
}

export function requireProjectServiceAccount(env, projectId, secretName) {
  const raw = env?.[secretName];
  if (typeof raw !== "string" || !raw.trim()) {
    throw new AppError(
      503,
      "PROJECT_CREDENTIALS_UNAVAILABLE",
      `Service account credentials are not provisioned for project '${projectId}'.`
    );
  }

  try {
    return parseProjectServiceAccount(raw, projectId);
  } catch {
    throw new AppError(
      503,
      "PROJECT_CREDENTIALS_UNAVAILABLE",
      `Service account credentials for project '${projectId}' are invalid.`
    );
  }
}

export async function mintFirebaseCustomToken(
  serviceAccount,
  uid,
  { nowMs = Date.now(), claims = null } = {}
) {
  if (typeof uid !== "string" || !uid.trim() || uid.length > MAX_UID_LENGTH) {
    throw new AppError(
      400,
      "INVALID_UID",
      `uid must be between 1 and ${MAX_UID_LENGTH} characters.`
    );
  }

  const iat = Math.floor(nowMs / 1000);
  const exp = iat + CUSTOM_TOKEN_TTL_SECONDS;
  const payload = {
    iss: serviceAccount.clientEmail,
    sub: serviceAccount.clientEmail,
    aud: IDENTITY_TOOLKIT_AUD,
    iat,
    exp,
    uid,
  };

  if (claims && typeof claims === "object" && !Array.isArray(claims)) {
    const filtered = {};
    for (const [key, value] of Object.entries(claims)) {
      if (RESERVED_CUSTOM_CLAIMS.has(key)) {
        throw new AppError(
          400,
          "INVALID_CUSTOM_CLAIMS",
          `Claim '${key}' is reserved and cannot be set on a custom token.`
        );
      }
      filtered[key] = value;
    }
    if (Object.keys(filtered).length > 0) {
      payload.claims = filtered;
    }
  }

  const headerSegment = base64UrlEncodeJson({ alg: "RS256", typ: "JWT" });
  const payloadSegment = base64UrlEncodeJson(payload);
  const signingInput = `${headerSegment}.${payloadSegment}`;

  let key;
  try {
    key = await crypto.subtle.importKey(
      "pkcs8",
      pemToPkcs8Buffer(serviceAccount.privateKey),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"]
    );
  } catch {
    throw new AppError(
      503,
      "PROJECT_CREDENTIALS_UNAVAILABLE",
      `Unable to import private key for project '${serviceAccount.projectId ?? "unknown"}'.`
    );
  }

  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput)
  );

  return {
    token: `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(signature))}`,
    expiresIn: CUSTOM_TOKEN_TTL_SECONDS,
  };
}

/**
 * Exchange a project's service account credential for a short-lived RTDB-scoped
 * Google OAuth2 access token and cache it in isolate memory.
 * Never returns private key material.
 */
export async function getProjectAccessToken(
  serviceAccount,
  { nowMs = Date.now(), fetchImpl = fetch } = {}
) {
  const tokenUri = serviceAccount.tokenUri || DEFAULT_OAUTH_TOKEN_URI;
  const cacheKey = `${serviceAccount.projectId ?? ""}|${serviceAccount.clientEmail}|${tokenUri}`;
  const cached = accessTokenCache.get(cacheKey);
  if (cached && nowMs < cached.expiresAtMs - OAUTH_TOKEN_REFRESH_BUFFER_MS) {
    const remainingSeconds = Math.max(
      1,
      Math.floor((cached.expiresAtMs - nowMs) / 1000)
    );
    return {
      accessToken: cached.accessToken,
      expiresIn: remainingSeconds,
    };
  }

  const iat = Math.floor(nowMs / 1000);
  const exp = iat + CUSTOM_TOKEN_TTL_SECONDS;
  const headerSegment = base64UrlEncodeJson({ alg: "RS256", typ: "JWT" });
  const payloadSegment = base64UrlEncodeJson({
    iss: serviceAccount.clientEmail,
    scope: FIREBASE_DATABASE_SCOPES,
    aud: tokenUri,
    iat,
    exp,
  });
  const signingInput = `${headerSegment}.${payloadSegment}`;

  let key;
  try {
    key = await crypto.subtle.importKey(
      "pkcs8",
      pemToPkcs8Buffer(serviceAccount.privateKey),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"]
    );
  } catch {
    throw new AppError(
      503,
      "PROJECT_CREDENTIALS_UNAVAILABLE",
      `Unable to import private key for project '${serviceAccount.projectId ?? "unknown"}'.`
    );
  }

  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput)
  );
  const assertion = `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(signature))}`;

  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  });

  const response = await fetchImpl(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  if (!response.ok) {
    const detail = (await response.text())
      .trim()
      .slice(0, OAUTH_ERROR_PREVIEW_LIMIT);
    throw new AppError(
      502,
      "OAUTH_TOKEN_EXCHANGE_FAILED",
      `Google OAuth2 token exchange failed (${response.status}) for project '${serviceAccount.projectId ?? "unknown"}': ${detail}`
    );
  }

  let tokenData;
  try {
    tokenData = await response.json();
  } catch {
    throw new AppError(
      502,
      "OAUTH_TOKEN_EXCHANGE_FAILED",
      `Google OAuth2 token response was not valid JSON for project '${serviceAccount.projectId ?? "unknown"}'.`
    );
  }

  const accessToken =
    typeof tokenData?.access_token === "string"
      ? tokenData.access_token.trim()
      : "";
  if (!accessToken) {
    throw new AppError(
      502,
      "OAUTH_TOKEN_EXCHANGE_FAILED",
      `Google OAuth2 token response was missing access_token for project '${serviceAccount.projectId ?? "unknown"}'.`
    );
  }

  const expiresIn = Number(tokenData.expires_in) || CUSTOM_TOKEN_TTL_SECONDS;
  accessTokenCache.set(cacheKey, {
    accessToken,
    expiresAtMs: nowMs + expiresIn * 1000,
  });

  return { accessToken, expiresIn };
}
