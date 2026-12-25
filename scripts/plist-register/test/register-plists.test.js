import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runCli, scanPlistFiles } from "../register-plists.mjs";

function writePlist(filePath, projectId, databaseUrl) {
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>PROJECT_ID</key>
  <string>${projectId}</string>
  <key>DATABASE_URL</key>
  <string>${databaseUrl}</string>
</dict>
</plist>
`;
  writeFileSync(filePath, content, "utf8");
}

test("scanPlistFiles honors recursive flag and ignores non-plist files", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "gazelle-scan-test-"));
  try {
    const subDir = path.join(tempDir, "nested");
    mkdirSync(subDir);
    writePlist(path.join(tempDir, "a.plist"), "proj-a", "https://proj-a.firebaseio.com");
    writeFileSync(path.join(tempDir, "notes.txt"), "ignore me");
    writePlist(path.join(subDir, "b.plist"), "proj-b", "https://proj-b.firebaseio.com");

    assert.equal(scanPlistFiles(tempDir, { recursive: false }).length, 1);
    assert.equal(scanPlistFiles(tempDir, { recursive: true }).length, 2);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("runCli dry-run previews payload, writes --output, and never calls fetch", async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "gazelle-dryrun-test-"));
  try {
    writePlist(path.join(tempDir, "one.plist"), "shard-1", "https://shard-1.firebaseio.com");
    writePlist(path.join(tempDir, "two.plist"), "shard-2", "https://shard-2.firebaseio.com");
    const outputFile = path.join(tempDir, "payload.json");

    let fetchCalled = false;
    let out = "";
    const { exitCode } = await runCli(
      ["--dir", tempDir, "--dry-run", "--default-capacity", "50", "--output", outputFile],
      {
        fetchImpl: async () => {
          fetchCalled = true;
          throw new Error("should not call fetch");
        },
        stdout: (text) => {
          out += text;
        },
        stderr: () => {},
      }
    );

    assert.equal(exitCode, 0);
    assert.equal(fetchCalled, false);
    assert.match(out, /Processed: 2/);
    assert.match(out, /FIREBASE_SA_SHARD_1/);

    const saved = JSON.parse(readFileSync(outputFile, "utf8"));
    assert.deepEqual(saved, {
      projects: [
        {
          project_id: "shard-1",
          database_url: "https://shard-1.firebaseio.com",
          max_capacity: 50,
        },
        {
          project_id: "shard-2",
          database_url: "https://shard-2.firebaseio.com",
          max_capacity: 50,
        },
      ],
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("runCli aborts on duplicates unless --allow-partial is passed, and sends authenticated POST otherwise", async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "gazelle-register-test-"));
  try {
    writePlist(path.join(tempDir, "first.plist"), "shard-1", "https://shard-1.firebaseio.com");
    writePlist(path.join(tempDir, "dup.plist"), "shard-1", "https://shard-1.firebaseio.com");
    writePlist(path.join(tempDir, "second.plist"), "shard-2", "https://shard-2.firebaseio.com");

    let capturedRequest = null;
    const mockFetch = async (url, init) => {
      capturedRequest = { url, init };
      return new Response(
        JSON.stringify({ registered: 2, created: 2, updated: 0 }),
        { status: 200 }
      );
    };

    let errOut = "";
    const strictResult = await runCli(
      [
        "--dir",
        tempDir,
        "--endpoint",
        "https://allocator.example.com/v1/admin/projects/register",
      ],
      {
        env: { ALLOCATOR_ADMIN_API_KEY: "admin-key-123" },
        fetchImpl: mockFetch,
        stdout: () => {},
        stderr: (text) => {
          errOut += text;
        },
      }
    );
    assert.equal(strictResult.exitCode, 1);
    assert.equal(capturedRequest, null);
    assert.match(errOut, /Aborting registration/);

    let okOut = "";
    const partialResult = await runCli(
      [
        "--dir",
        tempDir,
        "--endpoint",
        "https://allocator.example.com/v1/admin/projects/register",
        "--allow-partial",
      ],
      {
        env: { ALLOCATOR_ADMIN_API_KEY: "admin-key-123" },
        fetchImpl: mockFetch,
        stdout: (text) => {
          okOut += text;
        },
        stderr: () => {},
      }
    );
    assert.equal(partialResult.exitCode, 0);
    assert.equal(
      capturedRequest.url,
      "https://allocator.example.com/v1/admin/projects/register"
    );
    assert.equal(capturedRequest.init.headers.Authorization, "Bearer admin-key-123");
    assert.deepEqual(
      JSON.parse(capturedRequest.init.body).projects.map((p) => p.project_id),
      ["shard-1", "shard-2"]
    );
    assert.match(okOut, /Registration succeeded: registered=2 created=2 updated=0/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("runCli rejects remote http:// endpoint to protect admin token", async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "gazelle-http-test-"));
  try {
    writePlist(path.join(tempDir, "one.plist"), "shard-1", "https://shard-1.firebaseio.com");
    await assert.rejects(
      () =>
        runCli(
          [
            "--dir",
            tempDir,
            "--endpoint",
            "http://remote.example.com/v1/admin/projects/register",
          ],
          {
            env: { ALLOCATOR_ADMIN_API_KEY: "admin-key-123" },
            stdout: () => {},
            stderr: () => {},
          }
        ),
      /Must use https:\/\//
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
