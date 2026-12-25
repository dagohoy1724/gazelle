import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import {
  buildEarthquakesPayload,
  replaceEarthquakesInFirebase,
} from "./firebase.mjs";
import {
  fetchRecentEarthquakes,
  normalizeTursoPipelineUrl,
} from "../lib/turso.mjs";

const DEFAULT_DB_PATH = "/earthquakes";
const DEFAULT_LOOKBACK_HOURS = 24;

/**
 * Validate required environment variables and extract Turso & Firebase configuration.
 */
export function buildSyncConfig(env) {
  const tursoDatabaseUrl = env?.TURSO_DATABASE_URL?.trim();
  if (!tursoDatabaseUrl) {
    throw new Error("Missing required TURSO_DATABASE_URL binding.");
  }
  normalizeTursoPipelineUrl(tursoDatabaseUrl);

  const firebaseDatabaseUrl = env?.FIREBASE_DATABASE_URL?.trim();
  if (!firebaseDatabaseUrl) {
    throw new Error("Missing required FIREBASE_DATABASE_URL binding.");
  }

  const rawLookback = env?.LOOKBACK_HOURS;
  const lookbackHours =
    rawLookback === undefined ||
    rawLookback === null ||
    String(rawLookback).trim() === ""
      ? DEFAULT_LOOKBACK_HOURS
      : Number(rawLookback);

  if (!Number.isFinite(lookbackHours) || lookbackHours <= 0) {
    throw new Error(
      `Invalid LOOKBACK_HOURS '${rawLookback}'. Must be a positive number.`
    );
  }

  return {
    lookbackHours,
    turso: {
      databaseUrl: tursoDatabaseUrl,
      authToken: env?.TURSO_AUTH_TOKEN?.trim() || null,
    },
    firebase: {
      databaseUrl: firebaseDatabaseUrl,
      dbPath: env?.FIREBASE_DB_PATH?.trim() || DEFAULT_DB_PATH,
      serviceAccountJson: env?.FIREBASE_SERVICE_ACCOUNT_JSON?.trim() || null,
      databaseSecret:
        env?.FIREBASE_DATABASE_SECRET?.trim() ||
        env?.FIREBASE_AUTH_TOKEN?.trim() ||
        null,
    },
  };
}

/**
 * Fetch earthquakes from the lookback window in Turso and replace the Firebase RTDB snapshot.
 */
export async function syncEarthquakes(
  env,
  { nowMs = Date.now(), fetchImpl = fetch } = {}
) {
  const config = buildSyncConfig(env);
  const { earthquakes, cutoffMs } = await fetchRecentEarthquakes(config.turso, {
    nowMs,
    lookbackHours: config.lookbackHours,
    fetchImpl,
  });

  const payload = buildEarthquakesPayload(earthquakes, {
    nowMs,
    lookbackHours: config.lookbackHours,
  });

  await replaceEarthquakesInFirebase(config.firebase, payload, {
    nowMs,
    fetchImpl,
  });

  return {
    count: earthquakes.length,
    cutoffMs,
    updatedAtIso: payload.updated_at_iso,
    path: config.firebase.dbPath,
  };
}

/**
 * Determine which Firebase RTDB authentication mode is configured without exposing secrets.
 */
export function resolveAuthMode(firebaseConfig) {
  if (firebaseConfig?.serviceAccountJson) {
    return "service-account";
  }
  if (firebaseConfig?.databaseSecret) {
    return "database-secret";
  }
  return "none";
}

/**
 * Format a concise Markdown summary suitable for GITHUB_STEP_SUMMARY.
 */
export function formatMarkdownSummary({ result, lookbackHours, authMode }) {
  const cutoffIso = new Date(result.cutoffMs).toISOString();
  const lines = [
    "### Firebase Earthquake Sync",
    `- **Earthquakes synced:** ${result.count}`,
    `- **Target path:** \`${result.path}\``,
    `- **Lookback window:** ${lookbackHours} hour(s) (since \`${cutoffIso}\`)`,
    `- **Updated at:** \`${result.updatedAtIso}\``,
    `- **Auth mode:** \`${authMode}\``,
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * Execute one Turso-to-Firebase RTDB sync and return result plus summary markdown.
 */
export async function runFirebaseSync(
  env,
  { nowMs = Date.now(), fetchImpl = fetch } = {}
) {
  const config = buildSyncConfig(env);
  const authMode = resolveAuthMode(config.firebase);
  const result = await syncEarthquakes(env, { nowMs, fetchImpl });

  return {
    result,
    authMode,
    lookbackHours: config.lookbackHours,
    summaryMarkdown: formatMarkdownSummary({
      result,
      lookbackHours: config.lookbackHours,
      authMode,
    }),
  };
}

async function main() {
  const { summaryMarkdown } = await runFirebaseSync(process.env);
  process.stdout.write(summaryMarkdown);

  const summaryPath = process.env.GITHUB_STEP_SUMMARY?.trim() || null;
  if (summaryPath) {
    appendFileSync(summaryPath, summaryMarkdown, "utf8");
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
