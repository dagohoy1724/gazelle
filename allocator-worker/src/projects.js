import {
  getProjectAccessToken,
  hasValidServiceAccountSecret,
  requireProjectServiceAccount,
} from "./auth.js";
import {
  buildFirebaseClientConfig,
  classifyDbError,
  formatProjectRow,
  isAllowInsecureHttp,
  toServiceAccountSecretName,
  validateCapacity,
  validateDatabaseUrl,
  validateHealthStatus,
  validateOptionalMetadataJson,
  validateOptionalNotes,
  validateOptionalString,
  validateProjectId,
  validateStatus,
  validateUid,
} from "./db.js";
import { AppError } from "./http.js";

const DEFAULT_MAX_CAPACITY = 100;
const MAX_REGISTER_BATCH_SIZE = 200;

const CLIENT_STRING_FIELDS = [
  "api_key",
  "google_app_id",
  "gcm_sender_id",
  "bundle_id",
  "storage_bucket",
  "client_id",
];

const MUTABLE_PATCH_FIELDS = new Set([
  "database_url",
  "max_capacity",
  "status",
  "notes",
  "plist_metadata",
  "last_health_status",
  "last_health_check_at",
  ...CLIENT_STRING_FIELDS,
]);

const PROJECT_SELECT_COLUMNS = `
  project_id,
  database_url,
  api_key,
  google_app_id,
  gcm_sender_id,
  bundle_id,
  storage_bucket,
  client_id,
  plist_metadata_json,
  status,
  max_capacity,
  assigned_count,
  service_account_secret_name,
  last_health_check_at,
  last_health_status,
  notes,
  created_at,
  updated_at
`;

const UPSERT_PROJECT_SQL = `
  INSERT INTO firebase_projects (
    project_id,
    database_url,
    api_key,
    google_app_id,
    gcm_sender_id,
    bundle_id,
    storage_bucket,
    client_id,
    plist_metadata_json,
    status,
    max_capacity,
    assigned_count,
    service_account_secret_name,
    notes,
    created_at,
    updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
  ON CONFLICT (project_id) DO UPDATE SET
    database_url = excluded.database_url,
    api_key = CASE WHEN ? = 1 THEN excluded.api_key ELSE firebase_projects.api_key END,
    google_app_id = CASE WHEN ? = 1 THEN excluded.google_app_id ELSE firebase_projects.google_app_id END,
    gcm_sender_id = CASE WHEN ? = 1 THEN excluded.gcm_sender_id ELSE firebase_projects.gcm_sender_id END,
    bundle_id = CASE WHEN ? = 1 THEN excluded.bundle_id ELSE firebase_projects.bundle_id END,
    storage_bucket = CASE WHEN ? = 1 THEN excluded.storage_bucket ELSE firebase_projects.storage_bucket END,
    client_id = CASE WHEN ? = 1 THEN excluded.client_id ELSE firebase_projects.client_id END,
    plist_metadata_json = CASE WHEN ? = 1 THEN excluded.plist_metadata_json ELSE firebase_projects.plist_metadata_json END,
    status = CASE WHEN ? = 1 THEN excluded.status ELSE firebase_projects.status END,
    max_capacity = CASE WHEN ? = 1 THEN excluded.max_capacity ELSE firebase_projects.max_capacity END,
    notes = CASE WHEN ? = 1 THEN excluded.notes ELSE firebase_projects.notes END,
    updated_at = excluded.updated_at
`;

const INSERT_PROJECT_SQL = `
  INSERT INTO firebase_projects (
    project_id,
    database_url,
    api_key,
    google_app_id,
    gcm_sender_id,
    bundle_id,
    storage_bucket,
    client_id,
    plist_metadata_json,
    status,
    max_capacity,
    assigned_count,
    service_account_secret_name,
    notes,
    created_at,
    updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
`;

function resolveDefaultMaxCapacity(env) {
  const raw = env?.DEFAULT_MAX_CAPACITY;
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return DEFAULT_MAX_CAPACITY;
  }

  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new AppError(
      500,
      "INVALID_CONFIG",
      "DEFAULT_MAX_CAPACITY must be a non-negative integer."
    );
  }

  return parsed;
}

function normalizeProjectInput(rawItem, env, { defaultMaxCapacity }) {
  if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
    throw new AppError(
      400,
      "INVALID_PROJECT_ENTRY",
      "Each project entry must be a JSON object."
    );
  }

  const projectId = validateProjectId(rawItem.project_id);
  const databaseUrl = validateDatabaseUrl(rawItem.database_url, {
    allowInsecureHttp: isAllowInsecureHttp(env),
  });

  const hasStatus = rawItem.status !== undefined;
  const status = hasStatus ? validateStatus(rawItem.status) : "active";

  const hasMaxCapacity = rawItem.max_capacity !== undefined;
  const maxCapacity = hasMaxCapacity
    ? validateCapacity(rawItem.max_capacity, "max_capacity")
    : defaultMaxCapacity;

  const hasNotes = rawItem.notes !== undefined;
  const notes = hasNotes ? validateOptionalNotes(rawItem.notes) : null;

  const hasMetadata = rawItem.plist_metadata !== undefined;
  const plistMetadataJson = hasMetadata
    ? validateOptionalMetadataJson(rawItem.plist_metadata)
    : null;

  const clientFields = {};
  const clientFieldPresence = {};
  for (const field of CLIENT_STRING_FIELDS) {
    clientFieldPresence[field] = rawItem[field] !== undefined;
    clientFields[field] = clientFieldPresence[field]
      ? validateOptionalString(rawItem[field], field)
      : null;
  }

  return {
    projectId,
    databaseUrl,
    status,
    hasStatus,
    maxCapacity,
    hasMaxCapacity,
    notes,
    hasNotes,
    plistMetadataJson,
    hasMetadata,
    clientFields,
    clientFieldPresence,
    secretName: toServiceAccountSecretName(projectId),
  };
}

function formatWithAuthCheck(row, env) {
  return formatProjectRow(row, env, {
    checkCredentials: hasValidServiceAccountSecret,
  });
}

function validateIsoTimestamp(raw, fieldName) {
  if (raw === null) {
    return null;
  }
  if (typeof raw !== "string" || Number.isNaN(Date.parse(raw))) {
    throw new AppError(
      400,
      "INVALID_TIMESTAMP",
      `${fieldName} must be a valid ISO-8601 timestamp or null.`
    );
  }
  return new Date(raw).toISOString();
}

export async function registerProjects(
  db,
  env,
  body,
  { nowMs = Date.now() } = {}
) {
  if (!Array.isArray(body?.projects) || body.projects.length === 0) {
    throw new AppError(
      400,
      "INVALID_PAYLOAD",
      "projects must be a non-empty array."
    );
  }

  if (body.projects.length > MAX_REGISTER_BATCH_SIZE) {
    throw new AppError(
      400,
      "BATCH_TOO_LARGE",
      `Cannot register more than ${MAX_REGISTER_BATCH_SIZE} projects per request.`
    );
  }

  const defaultMaxCapacity = resolveDefaultMaxCapacity(env);
  const seenIds = new Set();
  const normalized = [];

  for (const item of body.projects) {
    const entry = normalizeProjectInput(item, env, { defaultMaxCapacity });
    if (seenIds.has(entry.projectId)) {
      throw new AppError(
        400,
        "DUPLICATE_PROJECT_ID",
        `Duplicate project_id '${entry.projectId}' in registration payload.`
      );
    }
    seenIds.add(entry.projectId);
    normalized.push(entry);
  }

  const projectIds = normalized.map((entry) => entry.projectId);
  const existingResult = await db
    .prepare(
      `SELECT project_id FROM firebase_projects WHERE project_id IN (SELECT value FROM json_each(?))`
    )
    .bind(JSON.stringify(projectIds))
    .all();

  const existingIds = new Set(
    (existingResult.results || []).map((row) => row.project_id)
  );
  const nowIso = new Date(nowMs).toISOString();

  const statements = normalized.map((entry) =>
    db
      .prepare(UPSERT_PROJECT_SQL)
      .bind(
        entry.projectId,
        entry.databaseUrl,
        entry.clientFields.api_key,
        entry.clientFields.google_app_id,
        entry.clientFields.gcm_sender_id,
        entry.clientFields.bundle_id,
        entry.clientFields.storage_bucket,
        entry.clientFields.client_id,
        entry.plistMetadataJson,
        entry.status,
        entry.maxCapacity,
        entry.secretName,
        entry.notes,
        nowIso,
        nowIso,
        entry.clientFieldPresence.api_key ? 1 : 0,
        entry.clientFieldPresence.google_app_id ? 1 : 0,
        entry.clientFieldPresence.gcm_sender_id ? 1 : 0,
        entry.clientFieldPresence.bundle_id ? 1 : 0,
        entry.clientFieldPresence.storage_bucket ? 1 : 0,
        entry.clientFieldPresence.client_id ? 1 : 0,
        entry.hasMetadata ? 1 : 0,
        entry.hasStatus ? 1 : 0,
        entry.hasMaxCapacity ? 1 : 0,
        entry.hasNotes ? 1 : 0
      )
  );

  statements.push(
    db
      .prepare(
        `SELECT ${PROJECT_SELECT_COLUMNS}
         FROM firebase_projects
         WHERE project_id IN (SELECT value FROM json_each(?))
         ORDER BY project_id ASC`
      )
      .bind(JSON.stringify(projectIds))
  );

  let results;
  try {
    results = await db.batch(statements);
  } catch (err) {
    const kind = classifyDbError(err);
    if (kind === "CHECK_VIOLATION") {
      throw new AppError(
        409,
        "CAPACITY_BELOW_ASSIGNED_COUNT",
        "Cannot reduce max_capacity below current assigned_count."
      );
    }
    if (kind === "UNIQUE_VIOLATION") {
      throw new AppError(
        409,
        "PROJECT_CONFLICT",
        "Registration conflicted with an existing project or secret binding."
      );
    }
    throw err;
  }

  const finalRows = results[results.length - 1]?.results || [];
  const created = projectIds.filter((id) => !existingIds.has(id)).length;

  return {
    registered: normalized.length,
    created,
    updated: normalized.length - created,
    projects: finalRows.map((row) => formatWithAuthCheck(row, env)),
  };
}

export async function createProject(
  db,
  env,
  body,
  { nowMs = Date.now() } = {}
) {
  const entry = normalizeProjectInput(body, env, {
    defaultMaxCapacity: resolveDefaultMaxCapacity(env),
  });
  const nowIso = new Date(nowMs).toISOString();

  try {
    await db
      .prepare(INSERT_PROJECT_SQL)
      .bind(
        entry.projectId,
        entry.databaseUrl,
        entry.clientFields.api_key,
        entry.clientFields.google_app_id,
        entry.clientFields.gcm_sender_id,
        entry.clientFields.bundle_id,
        entry.clientFields.storage_bucket,
        entry.clientFields.client_id,
        entry.plistMetadataJson,
        entry.status,
        entry.maxCapacity,
        entry.secretName,
        entry.notes,
        nowIso,
        nowIso
      )
      .run();
  } catch (err) {
    if (classifyDbError(err) === "UNIQUE_VIOLATION") {
      throw new AppError(
        409,
        "PROJECT_ALREADY_EXISTS",
        `Project '${entry.projectId}' is already registered.`
      );
    }
    throw err;
  }

  return getProject(db, env, entry.projectId);
}

export async function listProjects(db, env, { statusFilter = null } = {}) {
  let statement;
  if (statusFilter !== null && statusFilter !== "") {
    const validatedStatus = validateStatus(statusFilter);
    statement = db
      .prepare(
        `SELECT ${PROJECT_SELECT_COLUMNS}
         FROM firebase_projects
         WHERE status = ?
         ORDER BY assigned_count ASC, created_at ASC, project_id ASC`
      )
      .bind(validatedStatus);
  } else {
    statement = db.prepare(
      `SELECT ${PROJECT_SELECT_COLUMNS}
       FROM firebase_projects
       ORDER BY assigned_count ASC, created_at ASC, project_id ASC`
    );
  }

  const { results } = await statement.all();
  const projects = (results || []).map((row) => formatWithAuthCheck(row, env));

  const summary = {
    total_projects: projects.length,
    active_projects: 0,
    credentials_configured: 0,
    total_capacity: 0,
    total_assigned: 0,
  };

  for (const project of projects) {
    if (project.status === "active") {
      summary.active_projects += 1;
      summary.total_capacity += project.max_capacity;
    }
    if (project.credentials_configured) {
      summary.credentials_configured += 1;
    }
    summary.total_assigned += project.assigned_count;
  }

  return { summary, projects };
}

export async function listSyncTargets(
  db,
  env = null,
  {
    includeAll = false,
    includeTokens = false,
    nowMs = Date.now(),
    fetchImpl = fetch,
  } = {}
) {
  const sql = includeAll
    ? `SELECT project_id, database_url, status, assigned_count, service_account_secret_name
       FROM firebase_projects
       ORDER BY project_id ASC`
    : `SELECT project_id, database_url, status, assigned_count, service_account_secret_name
       FROM firebase_projects
       WHERE status = 'active' OR assigned_count > 0
       ORDER BY project_id ASC`;

  const { results } = await db.prepare(sql).all();
  const rows = results || [];

  if (!includeTokens) {
    return {
      targets: rows.map((row) => ({
        project_id: row.project_id,
        database_url: row.database_url,
        status: row.status,
        assigned_count: Number(row.assigned_count),
      })),
    };
  }

  const targets = await Promise.all(
    rows.map(async (row) => {
      const base = {
        project_id: row.project_id,
        database_url: row.database_url,
        status: row.status,
        assigned_count: Number(row.assigned_count),
      };
      try {
        const serviceAccount = requireProjectServiceAccount(
          env,
          row.project_id,
          row.service_account_secret_name
        );
        const { accessToken, expiresIn } = await getProjectAccessToken(
          serviceAccount,
          { nowMs, fetchImpl }
        );
        return {
          ...base,
          access_token: accessToken,
          access_token_expires_in: expiresIn,
        };
      } catch (err) {
        return {
          ...base,
          token_error: err instanceof Error ? err.message : String(err),
        };
      }
    })
  );

  return { targets };
}

export async function getProject(db, env, rawProjectId) {
  const projectId = validateProjectId(rawProjectId);
  const row = await db
    .prepare(
      `SELECT ${PROJECT_SELECT_COLUMNS}
       FROM firebase_projects
       WHERE project_id = ?`
    )
    .bind(projectId)
    .first();

  if (!row) {
    throw new AppError(
      404,
      "PROJECT_NOT_FOUND",
      `Project '${projectId}' was not found.`
    );
  }

  return formatWithAuthCheck(row, env);
}

export async function updateProject(
  db,
  env,
  rawProjectId,
  body,
  { nowMs = Date.now() } = {}
) {
  const projectId = validateProjectId(rawProjectId);
  const keys = Object.keys(body);

  if (keys.length === 0) {
    throw new AppError(
      400,
      "EMPTY_UPDATE",
      "Provide at least one updatable field."
    );
  }

  for (const key of keys) {
    if (!MUTABLE_PATCH_FIELDS.has(key)) {
      throw new AppError(
        400,
        "INVALID_FIELD",
        `Field '${key}' cannot be modified.`
      );
    }
  }

  const assignments = [];
  const params = [];

  if (body.database_url !== undefined) {
    assignments.push("database_url = ?");
    params.push(
      validateDatabaseUrl(body.database_url, {
        allowInsecureHttp: isAllowInsecureHttp(env),
      })
    );
  }
  if (body.max_capacity !== undefined) {
    assignments.push("max_capacity = ?");
    params.push(validateCapacity(body.max_capacity));
  }
  if (body.status !== undefined) {
    assignments.push("status = ?");
    params.push(validateStatus(body.status));
  }
  if (body.notes !== undefined) {
    assignments.push("notes = ?");
    params.push(validateOptionalNotes(body.notes));
  }
  if (body.plist_metadata !== undefined) {
    assignments.push("plist_metadata_json = ?");
    params.push(validateOptionalMetadataJson(body.plist_metadata));
  }
  if (body.last_health_status !== undefined) {
    assignments.push("last_health_status = ?");
    params.push(
      body.last_health_status === null
        ? null
        : validateHealthStatus(body.last_health_status)
    );
  }
  if (body.last_health_check_at !== undefined) {
    assignments.push("last_health_check_at = ?");
    params.push(
      validateIsoTimestamp(body.last_health_check_at, "last_health_check_at")
    );
  }

  for (const field of CLIENT_STRING_FIELDS) {
    if (body[field] !== undefined) {
      assignments.push(`${field} = ?`);
      params.push(validateOptionalString(body[field], field));
    }
  }

  assignments.push("updated_at = ?");
  params.push(new Date(nowMs).toISOString());
  params.push(projectId);

  let result;
  try {
    result = await db
      .prepare(
        `UPDATE firebase_projects
         SET ${assignments.join(", ")}
         WHERE project_id = ?`
      )
      .bind(...params)
      .run();
  } catch (err) {
    if (classifyDbError(err) === "CHECK_VIOLATION") {
      throw new AppError(
        409,
        "CAPACITY_BELOW_ASSIGNED_COUNT",
        "Cannot reduce max_capacity below current assigned_count."
      );
    }
    throw err;
  }

  if (Number(result.meta?.changes ?? 0) === 0) {
    throw new AppError(
      404,
      "PROJECT_NOT_FOUND",
      `Project '${projectId}' was not found.`
    );
  }

  return getProject(db, env, projectId);
}

export async function setProjectStatus(
  db,
  env,
  rawProjectId,
  status,
  { nowMs = Date.now() } = {}
) {
  return updateProject(db, env, rawProjectId, { status }, { nowMs });
}

export async function recordProjectHealth(
  db,
  env,
  rawProjectId,
  body,
  { nowMs = Date.now() } = {}
) {
  const healthStatus = validateHealthStatus(body.health_status);
  const patch = {
    last_health_status: healthStatus,
    last_health_check_at: new Date(nowMs).toISOString(),
  };

  if (body.project_status !== undefined) {
    patch.status = validateStatus(body.project_status);
  }

  return updateProject(db, env, rawProjectId, patch, { nowMs });
}

export async function deleteProject(db, _env, rawProjectId) {
  const projectId = validateProjectId(rawProjectId);

  let result;
  try {
    result = await db
      .prepare("DELETE FROM firebase_projects WHERE project_id = ?")
      .bind(projectId)
      .run();
  } catch (err) {
    if (classifyDbError(err) === "FOREIGN_KEY_VIOLATION") {
      const existing = await db
        .prepare(
          "SELECT assigned_count FROM firebase_projects WHERE project_id = ?"
        )
        .bind(projectId)
        .first();
      throw new AppError(
        409,
        "PROJECT_HAS_ASSIGNMENTS",
        `Cannot delete project '${projectId}' while users are assigned to it.`,
        { assigned_count: Number(existing?.assigned_count ?? 0) }
      );
    }
    throw err;
  }

  if (Number(result.meta?.changes ?? 0) === 0) {
    throw new AppError(
      404,
      "PROJECT_NOT_FOUND",
      `Project '${projectId}' was not found.`
    );
  }

  return { deleted: true, project_id: projectId };
}

export async function getAssignmentByUid(db, rawUid) {
  const uid = validateUid(rawUid);
  const row = await db
    .prepare(
      `SELECT
         ua.uid,
         ua.project_id,
         ua.assigned_at,
         ua.last_seen_at,
         fp.database_url,
         fp.api_key,
         fp.google_app_id,
         fp.gcm_sender_id,
         fp.bundle_id,
         fp.storage_bucket,
         fp.client_id,
         fp.status AS project_status
       FROM user_assignments ua
       JOIN firebase_projects fp ON fp.project_id = ua.project_id
       WHERE ua.uid = ?`
    )
    .bind(uid)
    .first();

  if (!row) {
    throw new AppError(
      404,
      "ASSIGNMENT_NOT_FOUND",
      `No RTDB assignment exists for user '${uid}'.`
    );
  }

  return {
    uid: row.uid,
    project_id: row.project_id,
    database_url: row.database_url,
    project_status: row.project_status,
    assigned_at: row.assigned_at,
    last_seen_at: row.last_seen_at,
    firebase_config: buildFirebaseClientConfig(row),
  };
}

export async function deleteAssignmentByUid(db, rawUid) {
  const uid = validateUid(rawUid);
  const result = await db
    .prepare("DELETE FROM user_assignments WHERE uid = ?")
    .bind(uid)
    .run();

  if (Number(result.meta?.changes ?? 0) === 0) {
    throw new AppError(
      404,
      "ASSIGNMENT_NOT_FOUND",
      `No RTDB assignment exists for user '${uid}'.`
    );
  }

  return { deleted: true, uid };
}
