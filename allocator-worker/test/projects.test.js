import assert from "node:assert/strict";
import test from "node:test";

import { allocateProjectForUser } from "../src/allocation.js";
import { toServiceAccountSecretName } from "../src/db.js";
import {
  createProject,
  deleteAssignmentByUid,
  deleteProject,
  getAssignmentByUid,
  getProject,
  listProjects,
  recordProjectHealth,
  registerProjects,
  setProjectStatus,
  updateProject,
} from "../src/projects.js";
import {
  createRsaTestKeyPair,
  createTestD1Database,
  makeServiceAccountJson,
} from "./helpers/d1-sqlite.js";

test("registerProjects creates projects, derives secret names, and re-registration preserves operational state", async () => {
  const db = createTestD1Database();
  const keyPair = createRsaTestKeyPair();
  const env = {
    DB: db,
    DEFAULT_MAX_CAPACITY: "50",
    [toServiceAccountSecretName("gazelle-shard-1")]: makeServiceAccountJson(
      "gazelle-shard-1",
      keyPair
    ),
  };

  const first = await registerProjects(db, env, {
    projects: [
      {
        project_id: "gazelle-shard-1",
        database_url: "https://gazelle-shard-1-default-rtdb.asia-southeast1.firebasedatabase.app/",
        api_key: "key-v1",
        bundle_id: "com.example.gazelle",
        plist_metadata: { IS_SIGNIN_ENABLED: true },
      },
      {
        project_id: "gazelle-shard-2",
        database_url: "https://gazelle-shard-2-default-rtdb.asia-southeast1.firebasedatabase.app",
      },
    ],
  });

  assert.equal(first.registered, 2);
  assert.equal(first.created, 2);
  assert.equal(first.updated, 0);
  assert.equal(first.projects[0].service_account_secret_name, "FIREBASE_SA_GAZELLE_SHARD_1");
  assert.equal(first.projects[0].credentials_configured, true);
  assert.equal(first.projects[1].credentials_configured, false);
  assert.equal(first.projects[0].max_capacity, 50);

  await allocateProjectForUser(db, env, "u1");
  await updateProject(db, env, "gazelle-shard-1", {
    max_capacity: 25,
    status: "disabled",
    notes: "draining",
  });

  // Re-registering without status/capacity/notes must preserve operational fields & assigned_count.
  const second = await registerProjects(db, env, {
    projects: [
      {
        project_id: "gazelle-shard-1",
        database_url: "https://gazelle-shard-1-default-rtdb.asia-southeast1.firebasedatabase.app",
        api_key: "key-v2",
      },
    ],
  });

  assert.equal(second.created, 0);
  assert.equal(second.updated, 1);
  const shard1 = second.projects[0];
  assert.equal(shard1.firebase_config.api_key, "key-v2");
  assert.equal(shard1.firebase_config.bundle_id, "com.example.gazelle");
  assert.equal(shard1.assigned_count, 1);
  assert.equal(shard1.max_capacity, 25);
  assert.equal(shard1.status, "disabled");
  assert.equal(shard1.notes, "draining");
  db.close();
});

test("registerProjects rejects duplicate PROJECT_ID atomically without inserting any row", async () => {
  const db = createTestD1Database();
  const env = { DB: db };

  await assert.rejects(
    () =>
      registerProjects(db, env, {
        projects: [
          {
            project_id: "dup-shard",
            database_url: "https://dup-shard-default-rtdb.firebaseio.com",
          },
          {
            project_id: "dup-shard",
            database_url: "https://dup-shard-other.firebaseio.com",
          },
        ],
      }),
    (err) => err.status === 400 && err.code === "DUPLICATE_PROJECT_ID"
  );

  const listed = await listProjects(db, env);
  assert.equal(listed.summary.total_projects, 0);
  db.close();
});

test("project CRUD enforces validation, lifecycle transitions, health updates, and delete guards", async () => {
  const db = createTestD1Database();
  const keyPair = createRsaTestKeyPair();
  const env = {
    DB: db,
    [toServiceAccountSecretName("shard-one")]: makeServiceAccountJson("shard-one", keyPair),
  };

  await assert.rejects(
    () =>
      createProject(db, env, {
        project_id: "Bad_ID",
        database_url: "https://bad.firebaseio.com",
      }),
    (err) => err.code === "INVALID_PROJECT_ID"
  );

  await assert.rejects(
    () =>
      createProject(db, env, {
        project_id: "shard-one",
        database_url: "http://shard-one.firebaseio.com",
      }),
    (err) => err.code === "INVALID_DATABASE_URL"
  );

  const created = await createProject(db, env, {
    project_id: "shard-one",
    database_url: "https://shard-one-default-rtdb.firebaseio.com",
    max_capacity: 5,
  });
  assert.equal(created.project_id, "shard-one");

  await assert.rejects(
    () =>
      createProject(db, env, {
        project_id: "shard-one",
        database_url: "https://shard-one-default-rtdb.firebaseio.com",
      }),
    (err) => err.status === 409 && err.code === "PROJECT_ALREADY_EXISTS"
  );

  await assert.rejects(
    () => updateProject(db, env, "shard-one", { assigned_count: 99 }),
    (err) => err.status === 400 && err.code === "INVALID_FIELD"
  );

  await allocateProjectForUser(db, env, "u1");

  const assignment = await getAssignmentByUid(db, "u1");
  assert.equal(assignment.project_id, "shard-one");

  await assert.rejects(
    () => deleteProject(db, env, "shard-one"),
    (err) =>
      err.status === 409 &&
      err.code === "PROJECT_HAS_ASSIGNMENTS" &&
      err.details.assigned_count === 1
  );

  const healthUpdated = await recordProjectHealth(db, env, "shard-one", {
    health_status: "unhealthy",
    project_status: "unhealthy",
  });
  assert.equal(healthUpdated.last_health_status, "unhealthy");
  assert.equal(healthUpdated.status, "unhealthy");
  assert.ok(healthUpdated.last_health_check_at);

  const enabled = await setProjectStatus(db, env, "shard-one", "active");
  assert.equal(enabled.status, "active");

  const fetched = await getProject(db, env, "shard-one");
  assert.equal(fetched.utilization_ratio, 0.2);

  await deleteAssignmentByUid(db, "u1");
  const deleted = await deleteProject(db, env, "shard-one");
  assert.deepEqual(deleted, { deleted: true, project_id: "shard-one" });
  db.close();
});
