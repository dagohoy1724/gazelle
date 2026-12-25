import { AppError } from "./http.js";

export const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
export const PROJECT_STATUSES = Object.freeze([
  "active",
  "disabled",
  "maintenance",
  "unhealthy",
]);
export const HEALTH_STATUSES = Object.freeze([
  "healthy",
  "degraded",
  "unhealthy",
  "unknown",
]);
export const SECRET_NAME_PREFIX = "FIREBASE_SA_";

const MAX_UID_LENGTH = 128;
const MAX_URL_LENGTH = 512;
const MAX_NOTES_LENGTH = 1000;
const MAX_CONFIG_FIELD_LENGTH = 512;
const MAX_METADATA_JSON_BYTES = 4096;
const MAX_CAPACITY_LIMIT = 1_000_000_000;

export function toServiceAccountSecretName(projectId) {
  const normalized = validateProjectId(projectId);
  return `${SECRET_NAME_PREFIX}${normalized.toUpperCase().replaceAll("-", "_")}`;
}

export function validateProjectId(raw) {
  if (typeof raw !== "string") {
    throw new AppError(
      400,
      "INVALID_PROJECT_ID",
      "project_id must be a non-empty string."
    );
  }

  const trimmed = raw.trim();
  if (!trimmed || !PROJECT_ID_PATTERN.test(trimmed)) {
    throw new AppError(
      400,
      "INVALID_PROJECT_ID",
      `Invalid project_id '${trimmed}'. Expected 3-63 lowercase letters, digits, or hyphens.`
    );
  }

  return trimmed;
}

export function validateUid(raw) {
  if (typeof raw !== "string") {
    throw new AppError(400, "INVALID_UID", "uid must be a non-empty string.");
  }

  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_UID_LENGTH) {
    throw new AppError(
      400,
      "INVALID_UID",
      `uid must be between 1 and ${MAX_UID_LENGTH} characters.`
    );
  }

  return trimmed;
}

export function validateDatabaseUrl(raw, { allowInsecureHttp = false } = {}) {
  if (typeof raw !== "string") {
    throw new AppError(
      400,
      "INVALID_DATABASE_URL",
      "database_url must be a non-empty string."
    );
  }

  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) {
    throw new AppError(
      400,
      "INVALID_DATABASE_URL",
      "database_url must be a valid URL string."
    );
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AppError(
      400,
      "INVALID_DATABASE_URL",
      `Invalid database_url '${trimmed}'.`
    );
  }

  const isLocalHttp =
    allowInsecureHttp &&
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");

  if ((parsed.protocol !== "https:" && !isLocalHttp) || !parsed.hostname) {
    throw new AppError(
      400,
      "INVALID_DATABASE_URL",
      `Unsupported database_url '${trimmed}'. Must use https://.`
    );
  }

  if (parsed.username || parsed.password) {
    throw new AppError(
      400,
      "INVALID_DATABASE_URL",
      "database_url must not contain embedded credentials."
    );
  }

  if (parsed.pathname.endsWith(".json")) {
    throw new AppError(
      400,
      "INVALID_DATABASE_URL",
      "database_url must be the RTDB root URL, not a .json endpoint."
    );
  }

  parsed.hash = "";
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = normalizedPath || "/";

  const result = parsed.toString();
  return parsed.pathname === "/" && !parsed.search
    ? result.replace(/\/$/, "")
    : result;
}

export function validateCapacity(raw, fieldName = "max_capacity") {
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < 0 ||
    raw > MAX_CAPACITY_LIMIT
  ) {
    throw new AppError(
      400,
      "INVALID_CAPACITY",
      `${fieldName} must be an integer between 0 and ${MAX_CAPACITY_LIMIT}.`
    );
  }

  return raw;
}

export function validateStatus(raw) {
  if (typeof raw !== "string" || !PROJECT_STATUSES.includes(raw)) {
    throw new AppError(
      400,
      "INVALID_STATUS",
      `status must be one of: ${PROJECT_STATUSES.join(", ")}.`
    );
  }

  return raw;
}

export function validateHealthStatus(raw) {
  if (typeof raw !== "string" || !HEALTH_STATUSES.includes(raw)) {
    throw new AppError(
      400,
      "INVALID_HEALTH_STATUS",
      `health_status must be one of: ${HEALTH_STATUSES.join(", ")}.`
    );
  }

  return raw;
}

export function validateOptionalString(
  raw,
  fieldName,
  maxLength = MAX_CONFIG_FIELD_LENGTH
) {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === null) {
    return null;
  }
  if (typeof raw !== "string") {
    throw new AppError(
      400,
      "INVALID_FIELD",
      `${fieldName} must be a string or null.`
    );
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length > maxLength) {
    throw new AppError(
      400,
      "INVALID_FIELD",
      `${fieldName} exceeds maximum length of ${maxLength} characters.`
    );
  }

  return trimmed;
}

export function validateOptionalNotes(raw) {
  return validateOptionalString(raw, "notes", MAX_NOTES_LENGTH);
}

export function validateOptionalMetadataJson(raw, fieldName = "plist_metadata") {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === null) {
    return null;
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new AppError(
      400,
      "INVALID_FIELD",
      `${fieldName} must be a JSON object or null.`
    );
  }

  const serialized = JSON.stringify(raw);
  const byteLength = new TextEncoder().encode(serialized).byteLength;
  if (byteLength > MAX_METADATA_JSON_BYTES) {
    throw new AppError(
      400,
      "INVALID_FIELD",
      `${fieldName} exceeds maximum size of ${MAX_METADATA_JSON_BYTES} bytes.`
    );
  }

  return serialized;
}

export function safeParseJsonObject(raw) {
  if (!raw || typeof raw !== "string") {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

export function isAllowInsecureHttp(env) {
  return String(env?.ALLOW_INSECURE_HTTP ?? "").trim().toLowerCase() === "true";
}

export function isSecretPresent(env, secretName) {
  const value = env?.[secretName];
  return typeof value === "string" && value.trim().length > 0;
}

export function buildFirebaseClientConfig(row) {
  const config = {
    project_id: row.project_id,
    database_url: row.database_url,
  };

  if (row.api_key) config.api_key = row.api_key;
  if (row.google_app_id) config.google_app_id = row.google_app_id;
  if (row.gcm_sender_id) config.gcm_sender_id = row.gcm_sender_id;
  if (row.bundle_id) config.bundle_id = row.bundle_id;
  if (row.storage_bucket) config.storage_bucket = row.storage_bucket;
  if (row.client_id) config.client_id = row.client_id;

  return config;
}

export function formatProjectRow(row, env, { checkCredentials } = {}) {
  const assignedCount = Number(row.assigned_count);
  const maxCapacity = Number(row.max_capacity);
  const credentialsConfigured = checkCredentials
    ? checkCredentials(env, row.project_id, row.service_account_secret_name)
    : isSecretPresent(env, row.service_account_secret_name);

  return {
    project_id: row.project_id,
    database_url: row.database_url,
    status: row.status,
    max_capacity: maxCapacity,
    assigned_count: assignedCount,
    available_capacity: Math.max(0, maxCapacity - assignedCount),
    utilization_ratio:
      maxCapacity > 0 ? Number((assignedCount / maxCapacity).toFixed(4)) : null,
    service_account_secret_name: row.service_account_secret_name,
    credentials_configured: credentialsConfigured,
    firebase_config: buildFirebaseClientConfig(row),
    plist_metadata: safeParseJsonObject(row.plist_metadata_json),
    last_health_check_at: row.last_health_check_at ?? null,
    last_health_status: row.last_health_status ?? null,
    notes: row.notes ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function classifyDbError(error) {
  const message = error instanceof Error ? error.message : String(error);

  if (message.includes("PROJECT_UNAVAILABLE_OR_FULL")) {
    return "PROJECT_UNAVAILABLE_OR_FULL";
  }
  if (/UNIQUE constraint failed/i.test(message)) {
    return "UNIQUE_VIOLATION";
  }
  if (/FOREIGN KEY constraint failed/i.test(message)) {
    return "FOREIGN_KEY_VIOLATION";
  }
  if (/CHECK constraint failed/i.test(message)) {
    return "CHECK_VIOLATION";
  }

  return "UNKNOWN";
}
