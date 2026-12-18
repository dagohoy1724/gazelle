import { mkdirSync, appendFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

import {
  EARTHQUAKE_COLUMNS,
  decodeHranaRows,
  executeTursoPipeline,
  normalizeTursoPipelineUrl,
} from "../../firebase-worker/src/turso.js";
import {
  CROSS_SOURCE_TIME_WINDOW_MS,
  planEarthquakeDeduplication,
} from "./dedup.mjs";

const MS_PER_HOUR = 60 * 60 * 1000;
const DEFAULT_PAGE_SIZE = 1000;
const SQLITE_SAFE_BIND_PARAMS = 500;
const DEFAULT_MAX_STATEMENTS_PER_TX = 18;
const SUMMARY_GROUP_LIMIT = 50;

/**
 * Parse boolean-like environment values such as "true", "1", "false", or "".
 */
export function parseBooleanFlag(rawValue, defaultValue = false) {
  if (rawValue === undefined || rawValue === null) {
    return defaultValue;
  }
  const normalized = String(rawValue).trim().toLowerCase();
  if (!normalized) {
    return defaultValue;
  }
  if (normalized === "true" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }
  throw new Error(`Invalid boolean flag value '${rawValue}'.`);
}

/**
 * Parse optional positive lookback hours; returns null for full-table scans.
 */
export function parseOptionalLookbackHours(rawValue) {
  if (rawValue === undefined || rawValue === null) {
    return null;
  }
  const trimmed = String(rawValue).trim();
  if (!trimmed) {
    return null;
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      `Invalid LOOKBACK_HOURS '${rawValue}'. Leave blank for full table or provide a positive number.`
    );
  }
  return parsed;
}

/**
 * Fetch earthquake rows from Turso using rowid keyset pagination.
 */
export async function fetchEarthquakesForDedup(
  tursoConfig,
  {
    lookbackHours = null,
    nowMs = Date.now(),
    pageSize = DEFAULT_PAGE_SIZE,
    fetchImpl = fetch,
  } = {}
) {
  if (!Number.isInteger(pageSize) || pageSize <= 0) {
    throw new Error("pageSize must be a positive integer.");
  }

  const columnsSql = ["rowid AS _rowid", ...EARTHQUAKE_COLUMNS].join(", ");
  const cutoffMs =
    lookbackHours !== null
      ? Math.floor(nowMs - lookbackHours * MS_PER_HOUR - CROSS_SOURCE_TIME_WINDOW_MS)
      : null;

  const records = [];
  let lastRowId = 0;

  while (true) {
    const sql =
      cutoffMs !== null
        ? `SELECT ${columnsSql} FROM earthquakes WHERE rowid > ? AND time_ms >= ? ORDER BY rowid ASC LIMIT ?`
        : `SELECT ${columnsSql} FROM earthquakes WHERE rowid > ? ORDER BY rowid ASC LIMIT ?`;
    const args =
      cutoffMs !== null ? [lastRowId, cutoffMs, pageSize] : [lastRowId, pageSize];

    const [result] = await executeTursoPipeline(
      tursoConfig,
      [{ sql, args }],
      { fetchImpl }
    );
    const rows = decodeHranaRows(result);
    if (rows.length === 0) {
      break;
    }

    const prevLastRowId = lastRowId;
    for (const row of rows) {
      const { _rowid: rowId, ...record } = row;
      if (typeof rowId === "number" && rowId > lastRowId) {
        lastRowId = rowId;
      }
      records.push(record);
    }

    if (rows.length < pageSize || lastRowId === prevLastRowId) {
      break;
    }
  }

  return records;
}

function chunkArray(items, size) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

/**
 * Build SQL statements for applying a deduplication plan.
 */
export function buildDeduplicationStatements(
  plan,
  { deleteBatchSize = SQLITE_SAFE_BIND_PARAMS } = {}
) {
  const statements = [];

  for (const update of plan.updates) {
    const entries = Object.entries(update.fields);
    if (entries.length === 0) {
      continue;
    }
    const setClause = entries.map(([col]) => `${col} = ?`).join(", ");
    const args = [...entries.map(([, val]) => val), update.id];
    statements.push({
      sql: `UPDATE earthquakes SET ${setClause} WHERE id = ?`,
      args,
    });
  }

  for (const idChunk of chunkArray(plan.deletedIds, deleteBatchSize)) {
    const placeholders = idChunk.map(() => "?").join(", ");
    statements.push({
      sql: `DELETE FROM earthquakes WHERE id IN (${placeholders})`,
      args: idChunk,
    });
  }

  return statements;
}

/**
 * Apply deduplication updates and deletes to Turso inside transactional batches.
 */
export async function applyDeduplicationPlan(
  tursoConfig,
  plan,
  {
    dryRun = false,
    deleteBatchSize = SQLITE_SAFE_BIND_PARAMS,
    maxStatementsPerTx = DEFAULT_MAX_STATEMENTS_PER_TX,
    fetchImpl = fetch,
  } = {}
) {
  if (dryRun) {
    return {
      applied: false,
      batchesExecuted: 0,
      statementsExecuted: 0,
    };
  }

  const statements = buildDeduplicationStatements(plan, { deleteBatchSize });
  if (statements.length === 0) {
    return {
      applied: true,
      batchesExecuted: 0,
      statementsExecuted: 0,
    };
  }

  const chunks = chunkArray(statements, maxStatementsPerTx);
  for (const chunk of chunks) {
    const txStatements = [
      { sql: "BEGIN IMMEDIATE", args: [] },
      ...chunk,
      { sql: "COMMIT", args: [] },
    ];
    await executeTursoPipeline(tursoConfig, txStatements, { fetchImpl });
  }

  return {
    applied: true,
    batchesExecuted: chunks.length,
    statementsExecuted: statements.length,
  };
}

/**
 * Format a concise Markdown summary suitable for GITHUB_STEP_SUMMARY.
 */
export function formatMarkdownSummary({
  dryRun,
  lookbackHours,
  plan,
  execution,
}) {
  const modeLabel = dryRun ? "DRY RUN (no changes written)" : "APPLIED";
  const scopeLabel =
    lookbackHours !== null ? `Last ${lookbackHours} hour(s)` : "Entire `earthquakes` table";

  const lines = [
    "### Turso Earthquake Deduplication",
    `- **Mode:** ${modeLabel}`,
    `- **Scope:** ${scopeLabel}`,
    `- **Rows scanned:** ${plan.totalScanned}`,
    `- **Surviving unique events:** ${plan.survivingCount}`,
    `- **Duplicate groups found:** ${plan.duplicateGroupCount}`,
    `- **Winner rows updated:** ${plan.updates.length}${dryRun ? " (planned)" : ""}`,
    `- **Duplicate rows deleted:** ${plan.deletedIds.length}${dryRun ? " (planned)" : ""}`,
  ];

  if (!dryRun && execution.batchesExecuted > 0) {
    lines.push(
      `- **Transaction batches executed:** ${execution.batchesExecuted} (${execution.statementsExecuted} SQL statements)`
    );
  }

  if (plan.groups.length > 0) {
    lines.push(
      "",
      "| Winner ID | Removed IDs | Time (UTC) | Sources | Title |",
      "| --- | --- | --- | --- | --- |"
    );
    const displayed = plan.groups.slice(0, SUMMARY_GROUP_LIMIT);
    for (const group of displayed) {
      const removed = group.deletedIds.map((id) => `\`${id}\``).join(", ");
      const safeTitle = String(group.winnerTitle ?? "").replace(/\|/g, "\\|");
      lines.push(
        `| \`${group.winnerId}\` | ${removed} | \`${group.timeIso ?? "n/a"}\` | \`${group.sources ?? "n/a"}\` | ${safeTitle} |`
      );
    }
    if (plan.groups.length > SUMMARY_GROUP_LIMIT) {
      lines.push(
        "",
        `_Showing first ${SUMMARY_GROUP_LIMIT} of ${plan.groups.length} duplicate groups._`
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Run end-to-end Turso earthquake deduplication.
 */
export async function runTursoDeduplication(
  tursoConfig,
  {
    dryRun = false,
    lookbackHours = null,
    nowMs = Date.now(),
    pageSize = DEFAULT_PAGE_SIZE,
    fetchImpl = fetch,
  } = {}
) {
  normalizeTursoPipelineUrl(tursoConfig.databaseUrl);

  const records = await fetchEarthquakesForDedup(tursoConfig, {
    lookbackHours,
    nowMs,
    pageSize,
    fetchImpl,
  });

  const plan = planEarthquakeDeduplication(records);
  const execution = await applyDeduplicationPlan(tursoConfig, plan, {
    dryRun,
    fetchImpl,
  });

  return {
    dryRun,
    lookbackHours,
    plan,
    execution,
    summaryMarkdown: formatMarkdownSummary({
      dryRun,
      lookbackHours,
      plan,
      execution,
    }),
  };
}

function parseCliArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--lookback-hours" || arg === "--report") {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for CLI argument '${arg}'.`);
      }
      if (arg === "--lookback-hours") {
        options.lookbackHours = argv[i + 1];
      } else {
        options.reportPath = argv[i + 1];
      }
      i += 1;
    } else {
      throw new Error(`Unknown CLI argument '${arg}'.`);
    }
  }
  return options;
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  const databaseUrl = process.env.TURSO_DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error("Missing required TURSO_DATABASE_URL environment variable.");
  }

  const dryRun =
    cli.dryRun !== undefined
      ? cli.dryRun
      : parseBooleanFlag(process.env.DRY_RUN, false);
  const lookbackHours = parseOptionalLookbackHours(
    cli.lookbackHours !== undefined ? cli.lookbackHours : process.env.LOOKBACK_HOURS
  );
  const reportPath = (cli.reportPath ?? process.env.REPORT_PATH ?? "").trim() || null;
  const summaryPath = process.env.GITHUB_STEP_SUMMARY?.trim() || null;

  const result = await runTursoDeduplication(
    {
      databaseUrl,
      authToken: process.env.TURSO_AUTH_TOKEN?.trim() || null,
    },
    { dryRun, lookbackHours }
  );

  process.stdout.write(result.summaryMarkdown);

  if (summaryPath) {
    appendFileSync(summaryPath, result.summaryMarkdown, "utf8");
  }

  if (reportPath) {
    mkdirSync(dirname(reportPath), { recursive: true });
    const reportPayload = {
      generatedAtIso: new Date().toISOString(),
      dryRun: result.dryRun,
      lookbackHours: result.lookbackHours,
      totalScanned: result.plan.totalScanned,
      survivingCount: result.plan.survivingCount,
      duplicateGroupCount: result.plan.duplicateGroupCount,
      updatedCount: result.plan.updates.length,
      deletedCount: result.plan.deletedIds.length,
      deletedIds: result.plan.deletedIds,
      groups: result.plan.groups,
    };
    writeFileSync(reportPath, `${JSON.stringify(reportPayload, null, 2)}\n`, "utf8");
  }
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
