import assert from "node:assert/strict";
import test from "node:test";

import { allocateProjectForUser } from "../src/allocation.js";
import { toServiceAccountSecretName } from "../src/db.js";
import { registerProjects, setProjectStatus, updateProject } from "../src/projects.js";
import {
  createRsaTestKeyPair,
  createTestD1Database,
  makeServiceAccountJson,
} from "./helpers/d1-sqlite.js";

function setupPool(projectIds, { maxCapacity = 10, hooks = {} } = {}) {
  const db = createTestD1Database({ hooks });
  const keyPair = createRsaTestKeyPair();
  const env = { DB: db, DEFAULT_MAX_CAPACITY: String(maxCapacity) };

  const projects = projectIds.map((id) => {
    env[toServiceAccountSecretName(id)] = makeServiceAccountJson(id, keyPair);
    return {
      project_id: id,
      database_url: `https://${id}-default-rtdb.asia-southeast1.firebasedatabase.app`,
      max_capacity: maxCapacity,
    };
  });

  return { db, env, keyPair, projects };
}

test("allocateProjectForUser distributes 6 users equally across 3 active projects (2 each)", async () => {
  const { db, env, projects } = setupPool(["shard-a", "shard-b", "shard-c"]);
  await registerProjects(db, env, { projects });

  const counts = new Map();
  for (let i = 1; i <= 6; i += 1) {
    const { row, isNew } = await allocateProjectForUser(db, env, `user-${i}`);
    assert.equal(isNew, true);
    counts.set(row.project_id, (counts.get(row.project_id) ?? 0) + 1);
  }

  assert.equal(counts.get("shard-a"), 2);
  assert.equal(counts.get("shard-b"), 2);
  assert.equal(counts.get("shard-c"), 2);

  const dbRows = db.raw
    .prepare("SELECT project_id, assigned_count FROM firebase_projects ORDER BY project_id")
    .all();
  assert.deepEqual(
    dbRows.map((r) => ({ project_id: r.project_id, assigned_count: r.assigned_count })),
    [
      { project_id: "shard-a", assigned_count: 2 },
      { project_id: "shard-b", assigned_count: 2 },
      { project_id: "shard-c", assigned_count: 2 },
    ]
  );
  db.close();
});

test("existing assignments stay sticky even when empty projects join or assigned project is disabled", async () => {
  const { db, env, keyPair, projects } = setupPool(["shard-a"]);
  await registerProjects(db, env, { projects });

  const first = await allocateProjectForUser(db, env, "sticky-user");
  assert.equal(first.row.project_id, "shard-a");
  assert.equal(first.isNew, true);

  // Add a brand new empty project and disable shard-a.
  env[toServiceAccountSecretName("shard-b")] = makeServiceAccountJson("shard-b", keyPair);
  await registerProjects(db, env, {
    projects: [
      {
        project_id: "shard-b",
        database_url: "https://shard-b-default-rtdb.asia-southeast1.firebasedatabase.app",
      },
    ],
  });
  await setProjectStatus(db, env, "shard-a", "disabled");

  const repeat = await allocateProjectForUser(db, env, "sticky-user");
  assert.equal(repeat.row.project_id, "shard-a");
  assert.equal(repeat.row.project_status, "disabled");
  assert.equal(repeat.isNew, false);

  // New user must skip disabled shard-a and land on active shard-b.
  const newUser = await allocateProjectForUser(db, env, "new-user");
  assert.equal(newUser.row.project_id, "shard-b");
  assert.equal(newUser.isNew, true);
  db.close();
});

test("allocateProjectForUser respects capacity limits, unavailable statuses, and missing credentials", async () => {
  const { db, env, projects } = setupPool(["shard-a", "shard-b", "shard-c"], {
    maxCapacity: 1,
  });
  delete env[toServiceAccountSecretName("shard-c")];
  await registerProjects(db, env, { projects });
  await setProjectStatus(db, env, "shard-b", "maintenance");

  const first = await allocateProjectForUser(db, env, "u1");
  assert.equal(first.row.project_id, "shard-a");

  // shard-a is now full, shard-b is in maintenance, shard-c lacks credentials.
  await assert.rejects(
    () => allocateProjectForUser(db, env, "u2"),
    (err) => err.status === 503 && err.code === "PROJECT_CREDENTIALS_UNAVAILABLE"
  );

  // Disable shard-c too -> pure capacity exhaustion error.
  await setProjectStatus(db, env, "shard-c", "unhealthy");
  await assert.rejects(
    () => allocateProjectForUser(db, env, "u2"),
    (err) => err.status === 503 && err.code === "NO_CAPACITY_AVAILABLE"
  );
  db.close();
});

test("concurrent requests for the same uid create only one assignment and increment count once", async () => {
  const hooks = {};
  const { db, env, projects } = setupPool(["shard-a", "shard-b"], {
    maxCapacity: 5,
    hooks,
  });
  await registerProjects(db, env, { projects });

  const releaseBarrier = createBarrier(6);
  hooks.beforeBatch = () => releaseBarrier();

  const results = await Promise.all(
    Array.from({ length: 6 }, () => allocateProjectForUser(db, env, "race-user"))
  );

  const uniqueProjects = new Set(results.map((r) => r.row.project_id));
  assert.equal(uniqueProjects.size, 1);
  assert.equal(results.filter((r) => r.isNew).length, 1);

  const totalAssignments = db.raw
    .prepare("SELECT COUNT(*) AS count FROM user_assignments")
    .get().count;
  const totalCounter = db.raw
    .prepare("SELECT SUM(assigned_count) AS total FROM firebase_projects")
    .get().total;
  assert.equal(totalAssignments, 1);
  assert.equal(totalCounter, 1);
  db.close();
});

test("concurrent requests for distinct users never exceed capacity across projects", async () => {
  const hooks = {};
  const { db, env, projects } = setupPool(["shard-a", "shard-b"], {
    maxCapacity: 2,
    hooks,
  });
  await registerProjects(db, env, { projects });

  const releaseBarrier = createBarrier(10);
  hooks.beforeBatch = () => releaseBarrier();

  const settled = await Promise.allSettled(
    Array.from({ length: 10 }, (_, idx) =>
      allocateProjectForUser(db, env, `concurrent-user-${idx}`)
    )
  );

  const fulfilled = settled.filter((s) => s.status === "fulfilled");
  const rejected = settled.filter((s) => s.status === "rejected");

  assert.equal(fulfilled.length, 4);
  assert.equal(rejected.length, 6);
  for (const failure of rejected) {
    assert.equal(failure.reason.status, 503);
    assert.equal(failure.reason.code, "NO_CAPACITY_AVAILABLE");
  }

  const rows = db.raw
    .prepare("SELECT project_id, assigned_count FROM firebase_projects ORDER BY project_id")
    .all();
  assert.deepEqual(
    rows.map((r) => ({ project_id: r.project_id, assigned_count: r.assigned_count })),
    [
      { project_id: "shard-a", assigned_count: 2 },
      { project_id: "shard-b", assigned_count: 2 },
    ]
  );

  const actualCounts = db.raw
    .prepare(
      "SELECT project_id, COUNT(*) AS cnt FROM user_assignments GROUP BY project_id ORDER BY project_id"
    )
    .all();
  assert.deepEqual(
    actualCounts.map((r) => ({ project_id: r.project_id, cnt: r.cnt })),
    [
      { project_id: "shard-a", cnt: 2 },
      { project_id: "shard-b", cnt: 2 },
    ]
  );
  db.close();
});

test("SQLite triggers and CHECK constraints block inconsistent direct writes and capacity reductions", async () => {
  const { db, env, projects } = setupPool(["shard-a", "shard-b"], {
    maxCapacity: 1,
  });
  await registerProjects(db, env, { projects });

  await allocateProjectForUser(db, env, "u1");
  await setProjectStatus(db, env, "shard-b", "disabled");

  // Direct insert into full project aborts via trigger.
  assert.throws(
    () =>
      db.raw
        .prepare("INSERT INTO user_assignments (uid, project_id) VALUES ('u2', 'shard-a')")
        .run(),
    /PROJECT_UNAVAILABLE_OR_FULL/
  );

  // Direct insert into disabled project aborts via trigger.
  assert.throws(
    () =>
      db.raw
        .prepare("INSERT INTO user_assignments (uid, project_id) VALUES ('u2', 'shard-b')")
        .run(),
    /PROJECT_UNAVAILABLE_OR_FULL/
  );

  // Lowering capacity below assigned_count fails cleanly with 409.
  await assert.rejects(
    () => updateProject(db, env, "shard-a", { max_capacity: 0 }),
    (err) => err.status === 409 && err.code === "CAPACITY_BELOW_ASSIGNED_COUNT"
  );

  // Admin delete decrements counter via trigger.
  db.raw.prepare("DELETE FROM user_assignments WHERE uid = 'u1'").run();
  const afterDelete = db.raw
    .prepare("SELECT assigned_count FROM firebase_projects WHERE project_id = 'shard-a'")
    .get();
  assert.equal(afterDelete.assigned_count, 0);

  // Move between active projects updates both counters atomically.
  await setProjectStatus(db, env, "shard-b", "active");
  await allocateProjectForUser(db, env, "u3");
  db.raw
    .prepare("UPDATE user_assignments SET project_id = 'shard-b' WHERE uid = 'u3'")
    .run();
  const movedRows = db.raw
    .prepare("SELECT project_id, assigned_count FROM firebase_projects ORDER BY project_id")
    .all();
  assert.deepEqual(
    movedRows.map((r) => ({ project_id: r.project_id, assigned_count: r.assigned_count })),
    [
      { project_id: "shard-a", assigned_count: 0 },
      { project_id: "shard-b", assigned_count: 1 },
    ]
  );
  db.close();
});

function createBarrier(expectedCount) {
  let arrived = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });

  return async () => {
    arrived += 1;
    if (arrived >= expectedCount) {
      release();
    }
    await gate;
  };
}
