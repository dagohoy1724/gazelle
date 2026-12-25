-- Initial schema for Firebase RTDB allocation and load distribution.
-- Uses PROJECT_ID as the unique identifier across projects and assignments.
-- Concurrency safety is enforced by single-writer D1 transactions,
-- PRIMARY KEY / FOREIGN KEY / CHECK constraints, and atomic AFTER INSERT /
-- UPDATE / DELETE triggers maintaining assigned_count.

CREATE TABLE IF NOT EXISTS firebase_projects (
  project_id TEXT PRIMARY KEY,
  database_url TEXT NOT NULL,
  api_key TEXT,
  google_app_id TEXT,
  gcm_sender_id TEXT,
  bundle_id TEXT,
  storage_bucket TEXT,
  client_id TEXT,
  plist_metadata_json TEXT,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'disabled', 'maintenance', 'unhealthy')),
  max_capacity INTEGER NOT NULL DEFAULT 100
    CHECK (max_capacity >= 0),
  assigned_count INTEGER NOT NULL DEFAULT 0
    CHECK (assigned_count >= 0 AND assigned_count <= max_capacity),
  service_account_secret_name TEXT NOT NULL UNIQUE,
  last_health_check_at TEXT,
  last_health_status TEXT
    CHECK (last_health_status IS NULL OR last_health_status IN ('healthy', 'degraded', 'unhealthy', 'unknown')),
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS user_assignments (
  uid TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  assigned_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_seen_at TEXT,
  metadata_json TEXT,
  FOREIGN KEY (project_id) REFERENCES firebase_projects(project_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_firebase_projects_allocatable
  ON firebase_projects (status, assigned_count, created_at, project_id);

CREATE INDEX IF NOT EXISTS idx_user_assignments_project_id
  ON user_assignments (project_id);

-- Enforce active status, capacity bound, and exact counter increment atomically on insert.
CREATE TRIGGER IF NOT EXISTS trg_user_assignments_after_insert
AFTER INSERT ON user_assignments
BEGIN
  UPDATE firebase_projects
  SET assigned_count = assigned_count + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE project_id = NEW.project_id
    AND status = 'active'
    AND assigned_count < max_capacity;

  SELECT CASE
    WHEN changes() = 0 THEN RAISE(ABORT, 'PROJECT_UNAVAILABLE_OR_FULL')
  END;
END;

-- Decrement assigned_count atomically when an assignment is explicitly removed.
CREATE TRIGGER IF NOT EXISTS trg_user_assignments_after_delete
AFTER DELETE ON user_assignments
BEGIN
  UPDATE firebase_projects
  SET assigned_count = assigned_count - 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE project_id = OLD.project_id;
END;

-- Keep counters consistent if an admin ever moves an assignment between projects.
CREATE TRIGGER IF NOT EXISTS trg_user_assignments_after_update_project
AFTER UPDATE OF project_id ON user_assignments
WHEN OLD.project_id != NEW.project_id
BEGIN
  UPDATE firebase_projects
  SET assigned_count = assigned_count - 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE project_id = OLD.project_id;

  UPDATE firebase_projects
  SET assigned_count = assigned_count + 1,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE project_id = NEW.project_id
    AND status = 'active'
    AND assigned_count < max_capacity;

  SELECT CASE
    WHEN changes() = 0 THEN RAISE(ABORT, 'PROJECT_UNAVAILABLE_OR_FULL')
  END;
END;
