import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  extractProjectFromPlist,
  extractProjectsFromFiles,
  parseXmlPlist,
  readPlistFile,
} from "../plist.mjs";

function makePlistXml(entries) {
  const pairs = Object.entries(entries).map(([key, value]) => {
    if (typeof value === "boolean") {
      return `  <key>${key}</key>\n  <${value ? "true" : "false"}/>`;
    }
    if (typeof value === "number") {
      return Number.isInteger(value)
        ? `  <key>${key}</key>\n  <integer>${value}</integer>`
        : `  <key>${key}</key>\n  <real>${value}</real>`;
    }
    return `  <key>${key}</key>\n  <string>${value}</string>`;
  });

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${pairs.join("\n")}
</dict>
</plist>
`;
}

test("parseXmlPlist parses standard GoogleService-Info.plist structures, comments, entities, and CDATA", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- generated plist -->
<plist version="1.0">
<dict>
  <key>PROJECT_ID</key>
  <string>gazelle-shard-1</string>
  <key>DATABASE_URL</key>
  <string>https://gazelle-shard-1-default-rtdb.asia-southeast1.firebasedatabase.app/?a=1&amp;b=2</string>
  <key>API_KEY</key>
  <string><![CDATA[AIzaSyTestKey]]></string>
  <key>IS_SIGNIN_ENABLED</key>
  <true/>
  <key>IS_ADS_ENABLED</key>
  <false/>
  <key>PLIST_VERSION</key>
  <integer>1</integer>
  <key>EMPTY_VALUE</key>
  <string/>
  <key>EXTRA_LIST</key>
  <array>
    <string>one</string>
    <real>2.5</real>
  </array>
</dict>
</plist>`;

  const parsed = parseXmlPlist(xml);
  assert.equal(parsed.PROJECT_ID, "gazelle-shard-1");
  assert.equal(
    parsed.DATABASE_URL,
    "https://gazelle-shard-1-default-rtdb.asia-southeast1.firebasedatabase.app/?a=1&b=2"
  );
  assert.equal(parsed.API_KEY, "AIzaSyTestKey");
  assert.equal(parsed.IS_SIGNIN_ENABLED, true);
  assert.equal(parsed.IS_ADS_ENABLED, false);
  assert.equal(parsed.PLIST_VERSION, 1);
  assert.equal(parsed.EMPTY_VALUE, "");
  assert.deepEqual(parsed.EXTRA_LIST, ["one", 2.5]);
});

test("parseXmlPlist rejects XXE entity declarations, malformed XML, and non-dict roots", () => {
  assert.throws(
    () =>
      parseXmlPlist(
        `<!DOCTYPE plist [<!ENTITY xxe "boom">]><plist version="1.0"><dict></dict></plist>`
      ),
    /entity declarations/i
  );

  assert.throws(
    () => parseXmlPlist(`<plist version="1.0"><dict><key>A</key><string>x</dict></plist>`),
    /Unexpected token/i
  );

  assert.throws(
    () => parseXmlPlist(`<plist version="1.0"><array><string>x</string></array></plist>`),
    /must be a <dict>/i
  );
});

test("extractProjectFromPlist validates PROJECT_ID, strips secret-like fields, and supports databaseUrlMap fallback", () => {
  assert.throws(
    () => extractProjectFromPlist({ DATABASE_URL: "https://x.firebaseio.com" }),
    /Missing or empty PROJECT_ID/
  );
  assert.throws(
    () => extractProjectFromPlist({ PROJECT_ID: "   ", DATABASE_URL: "https://x.firebaseio.com" }),
    /Missing or empty PROJECT_ID/
  );
  assert.throws(
    () => extractProjectFromPlist({ PROJECT_ID: "Bad_ID", DATABASE_URL: "https://x.firebaseio.com" }),
    /Invalid PROJECT_ID/
  );
  assert.throws(
    () => extractProjectFromPlist({ PROJECT_ID: "shard-alpha" }),
    /Missing DATABASE_URL/
  );

  const extracted = extractProjectFromPlist(
    {
      PROJECT_ID: "shard-alpha",
      API_KEY: "client-key",
      IS_SIGNIN_ENABLED: true,
      private_key: "must-never-be-copied",
      client_secret: "must-never-be-copied",
    },
    {
      databaseUrlMap: {
        "shard-alpha": "https://shard-alpha-default-rtdb.asia-southeast1.firebasedatabase.app/",
      },
      defaultMaxCapacity: 250,
    }
  );

  assert.deepEqual(extracted, {
    project_id: "shard-alpha",
    database_url: "https://shard-alpha-default-rtdb.asia-southeast1.firebasedatabase.app",
    api_key: "client-key",
    plist_metadata: { IS_SIGNIN_ENABLED: true },
    max_capacity: 250,
  });
});

test("extractProjectsFromFiles detects duplicate PROJECT_ID across differently named files and reports invalid files", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "gazelle-plist-test-"));
  try {
    const fileA = path.join(tempDir, "alpha-copy-one.plist");
    const fileB = path.join(tempDir, "totally-different-name.plist");
    const fileC = path.join(tempDir, "shard-beta.plist");
    const badFile = path.join(tempDir, "corrupt.plist");
    const missingIdFile = path.join(tempDir, "no-id.plist");

    writeFileSync(
      fileA,
      makePlistXml({
        PROJECT_ID: "gazelle-alpha",
        DATABASE_URL: "https://gazelle-alpha-default-rtdb.firebaseio.com",
      })
    );
    writeFileSync(
      fileB,
      makePlistXml({
        PROJECT_ID: "gazelle-alpha",
        DATABASE_URL: "https://gazelle-alpha-default-rtdb.firebaseio.com",
      })
    );
    writeFileSync(
      fileC,
      makePlistXml({
        PROJECT_ID: "gazelle-beta",
        DATABASE_URL: "https://gazelle-beta-default-rtdb.firebaseio.com",
      })
    );
    writeFileSync(badFile, "<not-valid-plist");
    writeFileSync(
      missingIdFile,
      makePlistXml({
        DATABASE_URL: "https://missing-id-default-rtdb.firebaseio.com",
      })
    );

    const result = extractProjectsFromFiles([fileC, fileB, fileA, badFile, missingIdFile]);
    assert.deepEqual(
      result.payload.projects.map((p) => p.project_id),
      ["gazelle-alpha", "gazelle-beta"]
    );
    assert.equal(result.processed.length, 2);
    assert.equal(result.duplicates.length, 1);
    assert.equal(result.duplicates[0].project_id, "gazelle-alpha");
    assert.equal(result.duplicates[0].first_file, fileA);
    assert.equal(result.duplicates[0].file, fileB);
    assert.equal(result.errors.length, 2);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("extractProjectsFromFiles classifies duplicate PROJECT_ID even when earlier-sorted copy omits DATABASE_URL", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "gazelle-dup-order-test-"));
  try {
    const incompleteEarlier = path.join(tempDir, "GoogleService-Info (1).plist");
    const completeLater = path.join(tempDir, "GoogleService-Info.plist");

    writeFileSync(
      incompleteEarlier,
      makePlistXml({ PROJECT_ID: "gazelle-same" })
    );
    writeFileSync(
      completeLater,
      makePlistXml({
        PROJECT_ID: "gazelle-same",
        DATABASE_URL: "https://gazelle-same-default-rtdb.asia-southeast1.firebasedatabase.app",
      })
    );

    const result = extractProjectsFromFiles([incompleteEarlier, completeLater]);
    assert.equal(result.processed.length, 1);
    assert.equal(result.processed[0].file, completeLater);
    assert.equal(result.duplicates.length, 1);
    assert.equal(result.duplicates[0].project_id, "gazelle-same");
    assert.equal(result.duplicates[0].file, incompleteEarlier);
    assert.equal(result.duplicates[0].first_file, completeLater);
    assert.equal(result.errors.length, 0);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("readPlistFile converts binary plist files via plutil on macOS", { skip: process.platform !== "darwin" }, () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "gazelle-bplist-test-"));
  try {
    const xmlFile = path.join(tempDir, "source.plist");
    const binFile = path.join(tempDir, "binary.plist");
    writeFileSync(
      xmlFile,
      makePlistXml({
        PROJECT_ID: "gazelle-binary-1",
        DATABASE_URL: "https://gazelle-binary-1-default-rtdb.firebaseio.com",
      })
    );
    execFileSync("plutil", ["-convert", "binary1", "-o", binFile, xmlFile]);

    const parsed = readPlistFile(binFile);
    assert.equal(parsed.PROJECT_ID, "gazelle-binary-1");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
