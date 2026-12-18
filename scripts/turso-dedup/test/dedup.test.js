import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { EARTHQUAKE_COLUMNS } from "../../../firebase-worker/src/turso.js";
import {
  formatCsvTokens,
  haversineKm,
  parseCsvTokens,
  parsePhivolcsBulletin,
  planEarthquakeDeduplication,
} from "../dedup.mjs";
import {
  parseBooleanFlag,
  parseOptionalLookbackHours,
  runTursoDeduplication,
} from "../turso-dedup.mjs";

function makeEq(id, overrides = {}) {
  const net = overrides.net ?? (id.startsWith("phivolcs_") ? "phivolcs" : "us");
  const isPhivolcs = net === "phivolcs";
  const place = overrides.place ?? "2 km ESE of Tarragona, Philippines";
  const mag = overrides.magnitude === undefined ? 4.6 : overrides.magnitude;
  return {
    id,
    title: overrides.title ?? (mag !== null && place ? `M ${mag} - ${place}` : id),
    place,
    magnitude: mag,
    mag_type: overrides.mag_type ?? (isPhivolcs ? null : "mww"),
    time_ms: overrides.time_ms === undefined ? 1_796_646_151_000 : overrides.time_ms,
    time_iso: overrides.time_iso ?? "2026-12-07T12:22:31+00:00",
    updated_ms: overrides.updated_ms === undefined ? (isPhivolcs ? null : 1_796_647_000_000) : overrides.updated_ms,
    updated_iso: overrides.updated_iso ?? (isPhivolcs ? null : "2026-12-07T12:30:00+00:00"),
    longitude: overrides.longitude === undefined ? 126.4695 : overrides.longitude,
    latitude: overrides.latitude === undefined ? 7.0431 : overrides.latitude,
    depth_km: overrides.depth_km === undefined ? 146.96 : overrides.depth_km,
    url: overrides.url ?? `https://example.com/${id}`,
    detail_url: overrides.detail_url ?? `https://example.com/detail/${id}`,
    status: overrides.status ?? (isPhivolcs ? null : "reviewed"),
    tsunami: overrides.tsunami ?? (isPhivolcs ? null : 0),
    significance: overrides.significance ?? (isPhivolcs ? null : 326),
    felt: overrides.felt ?? null,
    cdi: overrides.cdi ?? null,
    mmi: overrides.mmi ?? null,
    alert: overrides.alert ?? null,
    net,
    code: overrides.code ?? id,
    ids: overrides.ids === undefined ? `,${id},` : overrides.ids,
    sources: overrides.sources === undefined ? `,${net},` : overrides.sources,
    types: overrides.types ?? ",origin,",
    nst: overrides.nst ?? (isPhivolcs ? null : 40),
    dmin: overrides.dmin ?? (isPhivolcs ? null : 1.2),
    rms: overrides.rms ?? (isPhivolcs ? null : 0.8),
    gap: overrides.gap ?? (isPhivolcs ? null : 70.0),
    event_type: overrides.event_type ?? "earthquake",
    feed_id: overrides.feed_id ?? "2.5_day",
    scraped_at_iso: overrides.scraped_at_iso ?? "2026-12-07T12:35:00+00:00",
    ...overrides,
  };
}

function encodeHranaCell(value) {
  if (value === null || value === undefined) {
    return { type: "null" };
  }
  if (typeof value === "number") {
    return Number.isInteger(value)
      ? { type: "integer", value: String(value) }
      : { type: "float", value };
  }
  return { type: "text", value: String(value) };
}

function decodeArg(arg) {
  if (!arg || arg.type === "null") {
    return null;
  }
  if (arg.type === "integer" || arg.type === "float") {
    return Number(arg.value);
  }
  return arg.value;
}

async function startMockTursoServer(initialRows) {
  let rows = initialRows.map((row, idx) => ({ _rowid: idx + 1, ...row }));
  const executedSql = [];

  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v2/pipeline") {
      res.writeHead(404).end();
      return;
    }

    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const results = [];

    for (const item of payload.requests) {
      if (item.type === "close") {
        results.push({ type: "ok", response: { type: "close" } });
        continue;
      }

      const sql = item.stmt.sql;
      const args = (item.stmt.args || []).map(decodeArg);
      executedSql.push({ sql, args });

      if (sql === "BEGIN IMMEDIATE" || sql === "COMMIT") {
        results.push({
          type: "ok",
          response: {
            type: "execute",
            result: { cols: [], rows: [], affected_row_count: 0 },
          },
        });
        continue;
      }

      if (sql.startsWith("SELECT rowid AS _rowid")) {
        const hasTimeFilter = sql.includes("time_ms >= ?");
        const lastRowId = args[0];
        const cutoffMs = hasTimeFilter ? args[1] : null;
        const limit = hasTimeFilter ? args[2] : args[1];

        const matching = rows
          .filter(
            (r) =>
              r._rowid > lastRowId &&
              (cutoffMs === null || (r.time_ms !== null && r.time_ms >= cutoffMs))
          )
          .sort((a, b) => a._rowid - b._rowid)
          .slice(0, limit);

        const cols = ["_rowid", ...EARTHQUAKE_COLUMNS];
        results.push({
          type: "ok",
          response: {
            type: "execute",
            result: {
              cols: cols.map((name) => ({ name })),
              rows: matching.map((row) => cols.map((col) => encodeHranaCell(row[col]))),
              affected_row_count: 0,
            },
          },
        });
        continue;
      }

      if (sql.startsWith("UPDATE earthquakes SET ")) {
        const setMatch = sql.match(/^UPDATE earthquakes SET (.+) WHERE id = \?$/);
        const setCols = setMatch[1].split(",").map((part) => part.trim().split(" = ")[0]);
        const targetId = args[args.length - 1];
        const row = rows.find((r) => r.id === targetId);
        if (row) {
          setCols.forEach((col, idx) => {
            row[col] = args[idx];
          });
        }
        results.push({
          type: "ok",
          response: {
            type: "execute",
            result: { cols: [], rows: [], affected_row_count: row ? 1 : 0 },
          },
        });
        continue;
      }

      if (sql.startsWith("DELETE FROM earthquakes WHERE id IN ")) {
        const deleteSet = new Set(args);
        const before = rows.length;
        rows = rows.filter((r) => !deleteSet.has(r.id));
        results.push({
          type: "ok",
          response: {
            type: "execute",
            result: { cols: [], rows: [], affected_row_count: before - rows.length },
          },
        });
        continue;
      }

      results.push({
        type: "error",
        error: { code: "SQLITE_ERROR", message: `Unsupported mock SQL: ${sql}` },
      });
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ results }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();

  return {
    url: `http://127.0.0.1:${address.port}`,
    getRows: () => rows.map(({ _rowid, ...rest }) => rest),
    getExecutedSql: () => executedSql,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("haversineKm and CSV token helpers match expected formatting", () => {
  assert.equal(haversineKm(14.5995, 120.9842, 14.5995, 120.9842), 0);
  const dist = haversineKm(7.0431, 126.4695, 6.96, 126.69);
  assert.ok(dist > 25 && dist < 27);

  assert.deepEqual(parseCsvTokens(",us1,phivolcs_2,us1,"), ["us1", "phivolcs_2"]);
  assert.equal(formatCsvTokens(["us1", "phivolcs_2", "us1"]), ",us1,phivolcs_2,");
  assert.equal(formatCsvTokens([]), null);

  assert.deepEqual(parsePhivolcsBulletin("phivolcs_2026_1218_090829_B2F"), {
    prefix: "phivolcs_2026_1218_090829",
    revision: 2,
    isFinal: 1,
  });
});

test("planEarthquakeDeduplication merges USGS and PHIVOLCS cross-source duplicate", () => {
  const usgs = makeEq("us6000ug9i", {
    net: "us",
    time_ms: 1_796_646_151_600,
    latitude: 7.0431,
    longitude: 126.4695,
    depth_km: 146.96,
    magnitude: 4.6,
    place: null,
  });
  const phivolcs = makeEq("phivolcs_2026_1207_122228_B3F", {
    net: "phivolcs",
    time_ms: 1_796_646_120_000,
    latitude: 6.96,
    longitude: 126.69,
    depth_km: 142.0,
    magnitude: 4.5,
    place: "028 km S 69° E of Tarragona (Davao Oriental)",
  });

  const plan = planEarthquakeDeduplication([phivolcs, usgs]);

  assert.equal(plan.survivingCount, 1);
  assert.deepEqual(plan.deletedIds, ["phivolcs_2026_1207_122228_B3F"]);
  assert.equal(plan.updates.length, 1);
  assert.equal(plan.updates[0].id, "us6000ug9i");
  assert.equal(plan.updates[0].fields.place, "028 km S 69° E of Tarragona (Davao Oriental)");
  assert.equal(plan.updates[0].fields.ids, ",us6000ug9i,phivolcs_2026_1207_122228_B3F,");
  assert.equal(plan.updates[0].fields.sources, ",us,phivolcs,");
});

test("planEarthquakeDeduplication keeps only latest PHIVOLCS bulletin revision within 50km", () => {
  const b1 = makeEq("phivolcs_2026_1218_090829_B1", {
    latitude: 13.97,
    longitude: 120.14,
  });
  const b2f = makeEq("phivolcs_2026_1218_090829_B2F", {
    latitude: 13.98,
    longitude: 120.15,
  });
  const farSamePrefix = makeEq("phivolcs_2026_1218_090829_B3", {
    latitude: 15.5,
    longitude: 121.5,
  });

  const plan = planEarthquakeDeduplication([b1, b2f, farSamePrefix]);

  assert.equal(plan.survivingCount, 2);
  assert.deepEqual(plan.deletedIds, ["phivolcs_2026_1218_090829_B1"]);
  assert.equal(plan.groups[0].winnerId, "phivolcs_2026_1218_090829_B2F");
});

test("planEarthquakeDeduplication preserves distinct same-source aftershocks", () => {
  const first = makeEq("phivolcs_2026_1216_141150_B1F", {
    time_ms: 1_797_430_260_000,
    latitude: 11.07,
    longitude: 124.04,
    magnitude: 2.0,
  });
  const second = makeEq("phivolcs_2026_1216_141041_B2F", {
    time_ms: 1_797_430_200_000,
    latitude: 11.07,
    longitude: 124.03,
    magnitude: 2.3,
  });

  const plan = planEarthquakeDeduplication([first, second]);

  assert.equal(plan.survivingCount, 2);
  assert.equal(plan.duplicateGroupCount, 0);
  assert.deepEqual(plan.deletedIds, []);
  assert.deepEqual(plan.updates, []);
});

test("planEarthquakeDeduplication enforces 1-to-1 source-family constraint and merges transitive aliases", () => {
  const usgsMain = makeEq("us7000main", {
    updated_ms: 1_796_647_200_000,
    time_ms: 1_796_646_150_000,
    latitude: 7.04,
    longitude: 126.47,
    ids: ",us7000main,",
  });
  const usgsOther = makeEq("us7000other", {
    updated_ms: 1_796_647_100_000,
    time_ms: 1_796_646_170_000,
    latitude: 7.12,
    longitude: 126.55,
    ids: ",us7000other,",
  });
  const phivolcsBridge = makeEq("phivolcs_2026_1207_122230_B1", {
    time_ms: 1_796_646_151_000,
    latitude: 7.041,
    longitude: 126.471,
  });

  const aliasA = makeEq("ci100", { ids: ",ci100,", time_ms: 1_796_000_000_000 });
  const aliasC = makeEq("us100", { ids: ",us100,", updated_ms: 1_796_647_500_000, time_ms: 1_796_000_000_000 });
  const aliasBridge = makeEq("nc100", { ids: ",nc100,ci100,us100,", time_ms: 1_796_000_000_000 });

  const plan = planEarthquakeDeduplication([
    usgsMain,
    usgsOther,
    phivolcsBridge,
    aliasA,
    aliasC,
    aliasBridge,
  ]);

  assert.equal(plan.survivingCount, 3);
  assert.deepEqual(
    [...plan.deletedIds].sort(),
    ["ci100", "nc100", "phivolcs_2026_1207_122230_B1"]
  );
});

test("flag and lookback parsers validate inputs", () => {
  assert.equal(parseBooleanFlag("true", false), true);
  assert.equal(parseBooleanFlag("false", true), false);
  assert.equal(parseBooleanFlag("", true), true);
  assert.throws(() => parseBooleanFlag("maybe", false), /Invalid boolean/);

  assert.equal(parseOptionalLookbackHours(""), null);
  assert.equal(parseOptionalLookbackHours("24"), 24);
  assert.throws(() => parseOptionalLookbackHours("-5"), /Invalid LOOKBACK_HOURS/);
});

test("closed-loop HTTP integration: dry-run previews, apply deduplicates, and rerun is idempotent", async () => {
  const usgsWinner = makeEq("us6000ug9i", {
    time_ms: 1_796_646_151_600,
    latitude: 7.0431,
    longitude: 126.4695,
    magnitude: 4.6,
  });
  const phivolcsDup = makeEq("phivolcs_2026_1207_122228_B1", {
    time_ms: 1_796_646_120_000,
    latitude: 6.96,
    longitude: 126.69,
    magnitude: 4.5,
  });
  const phivolcsB1 = makeEq("phivolcs_2026_1218_090829_B1", {
    time_ms: 1_797_584_880_000,
    latitude: 13.97,
    longitude: 120.14,
  });
  const phivolcsB2f = makeEq("phivolcs_2026_1218_090829_B2F", {
    time_ms: 1_797_584_880_000,
    latitude: 13.98,
    longitude: 120.15,
  });
  const uniqueEvent = makeEq("us7000solo", {
    time_ms: 1_797_000_000_000,
    latitude: 20.0,
    longitude: 122.0,
  });

  const mockServer = await startMockTursoServer([
    phivolcsDup,
    phivolcsB1,
    usgsWinner,
    uniqueEvent,
    phivolcsB2f,
  ]);

  try {
    const config = { databaseUrl: mockServer.url, authToken: "test-token" };

    // 1. Dry-run with small pageSize to exercise keyset pagination without writing.
    const dryResult = await runTursoDeduplication(config, {
      dryRun: true,
      pageSize: 2,
    });
    assert.equal(dryResult.plan.totalScanned, 5);
    assert.equal(dryResult.plan.duplicateGroupCount, 2);
    assert.equal(dryResult.execution.applied, false);
    assert.equal(mockServer.getRows().length, 5);

    // 2. Apply deduplication inside transactional batch.
    const applyResult = await runTursoDeduplication(config, {
      dryRun: false,
      pageSize: 2,
    });
    assert.equal(applyResult.execution.applied, true);
    assert.equal(applyResult.execution.batchesExecuted, 1);

    const remaining = mockServer.getRows();
    assert.deepEqual(
      remaining.map((r) => r.id).sort(),
      ["phivolcs_2026_1218_090829_B2F", "us6000ug9i", "us7000solo"]
    );
    const updatedUsgs = remaining.find((r) => r.id === "us6000ug9i");
    assert.equal(updatedUsgs.ids, ",us6000ug9i,phivolcs_2026_1207_122228_B1,");
    assert.equal(updatedUsgs.sources, ",us,phivolcs,");

    // 3. Running again finds zero duplicates and performs zero writes.
    const rerunResult = await runTursoDeduplication(config, { dryRun: false });
    assert.equal(rerunResult.plan.duplicateGroupCount, 0);
    assert.equal(rerunResult.execution.statementsExecuted, 0);
  } finally {
    await mockServer.close();
  }
});

function runNodeScript(scriptPath, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({ status, stdout, stderr });
    });
  });
}

test("CLI entrypoint writes GITHUB_STEP_SUMMARY and JSON report against mock Turso server", async () => {
  const usgsWinner = makeEq("us6000ug9i", {
    time_ms: 1_796_646_151_600,
    latitude: 7.0431,
    longitude: 126.4695,
  });
  const phivolcsDup = makeEq("phivolcs_2026_1207_122228_B2F", {
    time_ms: 1_796_646_120_000,
    latitude: 6.96,
    longitude: 126.69,
  });

  const mockServer = await startMockTursoServer([phivolcsDup, usgsWinner]);
  const tempDir = mkdtempSync(join(tmpdir(), "gazelle-dedup-"));
  const summaryPath = join(tempDir, "summary.md");
  const reportPath = join(tempDir, "report.json");
  const scriptPath = fileURLToPath(new URL("../turso-dedup.mjs", import.meta.url));

  try {
    const proc = await runNodeScript(scriptPath, {
      ...process.env,
      TURSO_DATABASE_URL: mockServer.url,
      TURSO_AUTH_TOKEN: "cli-token",
      DRY_RUN: "false",
      LOOKBACK_HOURS: "",
      GITHUB_STEP_SUMMARY: summaryPath,
      REPORT_PATH: reportPath,
    });

    assert.equal(proc.status, 0, proc.stderr);
    assert.match(proc.stdout, /Duplicate rows deleted:\*\* 1/);

    const summaryMd = readFileSync(summaryPath, "utf8");
    assert.match(summaryMd, /\| `us6000ug9i` \| `phivolcs_2026_1207_122228_B2F` \|/);

    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.equal(report.deletedCount, 1);
    assert.deepEqual(report.deletedIds, ["phivolcs_2026_1207_122228_B2F"]);
    assert.deepEqual(
      mockServer.getRows().map((r) => r.id),
      ["us6000ug9i"]
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    await mockServer.close();
  }
});
