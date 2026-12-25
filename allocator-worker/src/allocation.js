import {
  hasValidServiceAccountSecret,
  mintFirebaseCustomToken,
  requireProjectServiceAccount,
} from "./auth.js";
import { buildFirebaseClientConfig } from "./db.js";
import { AppError } from "./http.js";

const GET_ASSIGNMENT_SQL = `
  SELECT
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
    fp.status AS project_status,
    fp.service_account_secret_name
  FROM user_assignments ua
  JOIN firebase_projects fp ON fp.project_id = ua.project_id
  WHERE ua.uid = ?
`;

const LIST_AVAILABLE_PROJECTS_SQL = `
  SELECT project_id, service_account_secret_name
  FROM firebase_projects
  WHERE status = 'active'
    AND assigned_count < max_capacity
  ORDER BY assigned_count ASC, created_at ASC, project_id ASC
`;

// Atomic sticky allocation: picks the lowest-load active project with remaining
// capacity and valid credentials. The AFTER INSERT trigger in 0001_initial_schema.sql
// atomically verifies status/capacity and increments assigned_count.
const ALLOCATE_ASSIGNMENT_SQL = `
  INSERT OR IGNORE INTO user_assignments (uid, project_id, assigned_at, last_seen_at)
  SELECT ?, fp.project_id, ?, ?
  FROM firebase_projects fp
  WHERE fp.status = 'active'
    AND fp.assigned_count < fp.max_capacity
    AND fp.project_id IN (SELECT value FROM json_each(?))
    AND NOT EXISTS (SELECT 1 FROM user_assignments WHERE uid = ?)
  ORDER BY fp.assigned_count ASC, fp.created_at ASC, fp.project_id ASC
  LIMIT 1
`;

export async function findExistingAssignment(db, uid) {
  return db.prepare(GET_ASSIGNMENT_SQL).bind(uid).first();
}

export function formatPublicAssignment(row) {
  return {
    uid: row.uid,
    project_id: row.project_id,
    database_url: row.database_url,
    assigned_at: row.assigned_at,
    project_status: row.project_status,
    firebase_config: buildFirebaseClientConfig(row),
  };
}

export async function allocateProjectForUser(
  db,
  env,
  uid,
  { nowMs = Date.now() } = {}
) {
  const existing = await findExistingAssignment(db, uid);
  if (existing) {
    return { row: existing, isNew: false };
  }

  const candidatesResult = await db.prepare(LIST_AVAILABLE_PROJECTS_SQL).all();
  const candidates = candidatesResult.results || [];

  if (candidates.length === 0) {
    throw new AppError(
      503,
      "NO_CAPACITY_AVAILABLE",
      "No active Firebase RTDB instances with available capacity."
    );
  }

  const eligibleProjectIds = candidates
    .filter((candidate) =>
      hasValidServiceAccountSecret(
        env,
        candidate.project_id,
        candidate.service_account_secret_name
      )
    )
    .map((candidate) => candidate.project_id);

  if (eligibleProjectIds.length === 0) {
    throw new AppError(
      503,
      "PROJECT_CREDENTIALS_UNAVAILABLE",
      "Active Firebase RTDB instances do not have valid service account credentials configured."
    );
  }

  const nowIso = new Date(nowMs).toISOString();
  const [insertResult, selectResult] = await db.batch([
    db
      .prepare(ALLOCATE_ASSIGNMENT_SQL)
      .bind(uid, nowIso, nowIso, JSON.stringify(eligibleProjectIds), uid),
    db.prepare(GET_ASSIGNMENT_SQL).bind(uid),
  ]);

  const assignedRow = selectResult?.results?.[0];
  if (!assignedRow) {
    throw new AppError(
      503,
      "NO_CAPACITY_AVAILABLE",
      "No active Firebase RTDB instances with available capacity."
    );
  }

  return {
    row: assignedRow,
    isNew: Number(insertResult?.meta?.changes ?? 0) > 0,
  };
}

export async function allocateWithCustomToken(
  db,
  env,
  uid,
  { nowMs = Date.now() } = {}
) {
  const { row, isNew } = await allocateProjectForUser(db, env, uid, { nowMs });
  const serviceAccount = requireProjectServiceAccount(
    env,
    row.project_id,
    row.service_account_secret_name
  );
  const { token, expiresIn } = await mintFirebaseCustomToken(
    serviceAccount,
    uid,
    { nowMs }
  );

  return {
    isNew,
    payload: {
      ...formatPublicAssignment(row),
      custom_token: token,
      custom_token_expires_in: expiresIn,
      is_new_assignment: isNew,
    },
  };
}
