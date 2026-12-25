import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  loadServiceAccountsFromFiles,
  parseServiceAccountFile,
  runCli,
} from "../upload-adminsdk-secrets.mjs";

function makeSaJson(projectId, overrides = {}) {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });

  return JSON.stringify(
    {
      type: "service_account",
      project_id: projectId,
      client_email: `firebase-adminsdk@${projectId}.iam.gserviceaccount.com`,
      private_key: privateKey,
      ...overrides,
    },
    null,
    2
  );
}

test("parseServiceAccountFile validates JSON, minifies payload, derives secret name, and rejects invalid inputs", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "gazelle-sa-parse-test-"));
  try {
    const validPath = path.join(tempDir, "valid.json");
    writeFileSync(validPath, makeSaJson("gazelle-shard-1"));

    const parsed = parseServiceAccountFile(validPath);
    assert.equal(parsed.project_id, "gazelle-shard-1");
    assert.equal(parsed.secret_name, "FIREBASE_SA_GAZELLE_SHARD_1");
    assert.ok(parsed.bytes < 5000);
    assert.equal(parsed.payload.includes("\n"), false);

    const badType = path.join(tempDir, "bad-type.json");
    writeFileSync(badType, JSON.stringify({ type: "authorized_user" }));
    assert.throws(() => parseServiceAccountFile(badType), /service_account/);

    const badPem = path.join(tempDir, "bad-pem.json");
    writeFileSync(
      badPem,
      makeSaJson("gazelle-shard-2", {
        private_key: "-----BEGIN PRIVATE KEY-----\n$$$bad$$$\n-----END PRIVATE KEY-----",
      })
    );
    assert.throws(() => parseServiceAccountFile(badPem), /not valid base64 PEM/);

    const oversized = path.join(tempDir, "huge.json");
    writeFileSync(
      oversized,
      makeSaJson("gazelle-shard-3", { padding: "x".repeat(5500) })
    );
    assert.throws(() => parseServiceAccountFile(oversized), /exceeding Cloudflare Worker/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("loadServiceAccountsFromFiles detects duplicate project_id and runCli never leaks private keys", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "gazelle-sa-cli-test-"));
  try {
    const saA = makeSaJson("shard-alpha");
    const saADup = makeSaJson("shard-alpha");
    const saB = makeSaJson("shard-beta");
    writeFileSync(path.join(tempDir, "a.json"), saA);
    writeFileSync(path.join(tempDir, "a-renamed-copy.json"), saADup);
    writeFileSync(path.join(tempDir, "b.json"), saB);

    const scan = loadServiceAccountsFromFiles([
      path.join(tempDir, "b.json"),
      path.join(tempDir, "a-renamed-copy.json"),
      path.join(tempDir, "a.json"),
    ]);
    assert.equal(scan.entries.length, 2);
    assert.equal(scan.duplicates.length, 1);
    assert.equal(scan.duplicates[0].project_id, "shard-alpha");

    const calls = [];
    const mockRun = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { status: 0, stdout: "", stderr: "" };
    };

    let dryOut = "";
    const dryRes = runCli(["--dir", tempDir, "--dry-run"], {
      runCommand: mockRun,
      stdout: (text) => {
        dryOut += text;
      },
      stderr: () => {},
    });
    assert.equal(dryRes.exitCode, 1);
    assert.equal(calls.length, 0);
    assert.equal(dryOut.includes("PRIVATE KEY"), false);

    let errOut = "";
    const strictRes = runCli(["--dir", tempDir, "--worker-dir", "/tmp/w"], {
      runCommand: mockRun,
      stdout: () => {},
      stderr: (text) => {
        errOut += text;
      },
    });
    assert.equal(strictRes.exitCode, 1);
    assert.equal(calls.length, 0);
    assert.match(errOut, /Aborting secret upload/);

    let okOut = "";
    const partialRes = runCli(
      ["--dir", tempDir, "--worker-dir", "/tmp/w", "--allow-partial"],
      {
        runCommand: mockRun,
        stdout: (text) => {
          okOut += text;
        },
        stderr: () => {},
      }
    );
    assert.equal(partialRes.exitCode, 0);
    assert.equal(calls.length, 2);
    assert.deepEqual(
      calls.map((c) => c.args),
      [
        ["wrangler", "secret", "put", "FIREBASE_SA_SHARD_ALPHA"],
        ["wrangler", "secret", "put", "FIREBASE_SA_SHARD_BETA"],
      ]
    );
    assert.equal(calls[0].opts.cwd, "/tmp/w");
    assert.equal(JSON.parse(calls[0].opts.input).project_id, "shard-alpha");
    assert.equal(okOut.includes("PRIVATE KEY"), false);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
