const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";
const FIREBASE_SCOPES = [
  "https://www.googleapis.com/auth/firebase.database",
  "https://www.googleapis.com/auth/userinfo.email",
].join(" ");
const MS_PER_HOUR = 60 * 60 * 1000;
const TOKEN_TTL_SECONDS = 3600;
const TOKEN_REFRESH_BUFFER_MS = 60_000;
const ERROR_PREVIEW_LIMIT = 300;

const tokenCache = new Map();

/**
 * Clear cached OAuth2 access tokens (intended for tests).
 */
export function clearTokenCache() {
  tokenCache.clear();
}

/**
 * Sanitize an earthquake ID so it is a valid Firebase Realtime Database key.
 */
export function sanitizeFirebaseKey(rawKey, fallbackIndex = 0) {
  const cleaned = String(rawKey ?? "")
    .trim()
    .replace(/[\x00-\x1f\x7f.$#[\]/]/g, "_");
  return cleaned || `event_${fallbackIndex}`;
}

/**
 * Build the replacement payload written to Firebase Realtime Database.
 */
export function buildEarthquakesPayload(
  earthquakes,
  { nowMs = Date.now(), lookbackHours = 24 } = {}
) {
  const items = {};
  for (let i = 0; i < earthquakes.length; i += 1) {
    const record = earthquakes[i];
    const key = sanitizeFirebaseKey(record?.id, i);
    items[key] = record;
  }

  return {
    updated_at_ms: nowMs,
    updated_at_iso: new Date(nowMs).toISOString(),
    window_hours: lookbackHours,
    window_start_ms: Math.floor(nowMs - lookbackHours * MS_PER_HOUR),
    count: earthquakes.length,
    earthquakes: items,
  };
}

/**
 * Resolve the Firebase Realtime Database REST endpoint URL for a given path.
 */
export function buildFirebaseTargetUrl(
  databaseUrl,
  dbPath = "/earthquakes",
  queryParams = {}
) {
  const cleanedUrl = typeof databaseUrl === "string" ? databaseUrl.trim() : "";
  if (!cleanedUrl) {
    throw new Error("Missing required FIREBASE_DATABASE_URL.");
  }

  let parsed;
  try {
    parsed = new URL(cleanedUrl);
  } catch {
    throw new Error(`Invalid FIREBASE_DATABASE_URL '${databaseUrl}'.`);
  }

  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    !parsed.hostname
  ) {
    throw new Error(
      `Unsupported FIREBASE_DATABASE_URL '${databaseUrl}'. Expected https:// or http://.`
    );
  }

  const normalizedSegment = String(dbPath || "/earthquakes")
    .trim()
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.json$/i, "");

  if (!normalizedSegment) {
    throw new Error("FIREBASE_DB_PATH must resolve to a non-empty database path.");
  }

  const basePath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = `${basePath}/${normalizedSegment}.json`;
  parsed.hash = "";

  for (const [key, value] of Object.entries(queryParams)) {
    if (value !== undefined && value !== null && value !== "") {
      parsed.searchParams.set(key, String(value));
    }
  }

  return parsed.toString();
}

function base64UrlEncodeBytes(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlEncodeJson(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  return base64UrlEncodeBytes(bytes);
}

function pemToPkcs8Buffer(pem) {
  const body = pem
    .replace(/\\n/g, "")
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

/**
 * Parse and validate a Firebase Service Account JSON credential.
 */
export function parseServiceAccountJson(rawJson) {
  let parsed = rawJson;
  if (typeof rawJson === "string") {
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON.");
    }
  }

  const clientEmail = parsed?.client_email?.trim();
  const privateKey = parsed?.private_key?.trim();
  const tokenUri = parsed?.token_uri?.trim() || DEFAULT_TOKEN_URI;

  if (!clientEmail || !privateKey) {
    throw new Error(
      "FIREBASE_SERVICE_ACCOUNT_JSON must contain client_email and private_key."
    );
  }

  return { clientEmail, privateKey, tokenUri };
}

async function createServiceAccountJwt(serviceAccount, nowMs) {
  const iat = Math.floor(nowMs / 1000);
  const exp = iat + TOKEN_TTL_SECONDS;

  const headerSegment = base64UrlEncodeJson({ alg: "RS256", typ: "JWT" });
  const claimSegment = base64UrlEncodeJson({
    iss: serviceAccount.clientEmail,
    scope: FIREBASE_SCOPES,
    aud: serviceAccount.tokenUri,
    iat,
    exp,
  });

  const signingInput = `${headerSegment}.${claimSegment}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToPkcs8Buffer(serviceAccount.privateKey),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput)
  );

  return `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(signature))}`;
}

/**
 * Obtain and cache a Google OAuth2 access token for Firebase RTDB REST calls.
 */
export async function getServiceAccountAccessToken(
  serviceAccountInput,
  { nowMs = Date.now(), fetchImpl = fetch } = {}
) {
  const serviceAccount =
    typeof serviceAccountInput === "string"
      ? parseServiceAccountJson(serviceAccountInput)
      : serviceAccountInput;

  const cacheKey = `${serviceAccount.clientEmail}|${serviceAccount.tokenUri}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && nowMs < cached.expiresAtMs - TOKEN_REFRESH_BUFFER_MS) {
    return cached.accessToken;
  }

  const assertion = await createServiceAccountJwt(serviceAccount, nowMs);
  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  });

  const response = await fetchImpl(serviceAccount.tokenUri, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });

  if (!response.ok) {
    const errText = (await response.text()).trim().slice(0, ERROR_PREVIEW_LIMIT);
    throw new Error(
      `Google OAuth2 token exchange failed (${response.status}): ${errText}`
    );
  }

  const tokenData = await response.json();
  const accessToken = tokenData?.access_token;
  if (!accessToken) {
    throw new Error("Google OAuth2 response is missing access_token.");
  }

  const expiresInSec = Number(tokenData.expires_in) || TOKEN_TTL_SECONDS;
  tokenCache.set(cacheKey, {
    accessToken,
    expiresAtMs: nowMs + expiresInSec * 1000,
  });

  return accessToken;
}

/**
 * Replace all data at the target Firebase Realtime Database path using HTTP PUT.
 */
export async function replaceEarthquakesInFirebase(
  config,
  payload,
  { nowMs = Date.now(), fetchImpl = fetch } = {}
) {
  const headers = {
    "Content-Type": "application/json",
  };
  const queryParams = { print: "silent" };

  const accessTokenOverride = config.accessToken?.trim();
  const serviceAccountJson = config.serviceAccountJson?.trim();
  const databaseSecret = config.databaseSecret?.trim();

  if (accessTokenOverride) {
    headers.Authorization = `Bearer ${accessTokenOverride}`;
  } else if (serviceAccountJson) {
    const accessToken = await getServiceAccountAccessToken(serviceAccountJson, {
      nowMs,
      fetchImpl,
    });
    headers.Authorization = `Bearer ${accessToken}`;
  } else if (databaseSecret) {
    queryParams.auth = databaseSecret;
  }

  const targetUrl = buildFirebaseTargetUrl(
    config.databaseUrl,
    config.dbPath,
    queryParams
  );

  const response = await fetchImpl(targetUrl, {
    method: "PUT",
    headers,
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const bodyText = (await response.text()).trim().slice(0, ERROR_PREVIEW_LIMIT);
    const hasAuth = Boolean(
      accessTokenOverride || serviceAccountJson || databaseSecret
    );
    const hint =
      (response.status === 401 || response.status === 403) && !hasAuth
        ? " (configure ALLOCATOR_SYNC_URL with include_tokens, FIREBASE_SERVICE_ACCOUNT_JSON, or FIREBASE_DATABASE_SECRET)"
        : "";
    throw new Error(`Firebase RTDB PUT failed (${response.status})${hint}: ${bodyText}`);
  }
}
