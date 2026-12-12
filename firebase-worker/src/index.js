import {
  buildEarthquakesPayload,
  replaceEarthquakesInFirebase,
} from "./firebase.js";
import { fetchRecentEarthquakes, normalizeTursoPipelineUrl } from "./turso.js";

const DEFAULT_DB_PATH = "/earthquakes";
const DEFAULT_LOOKBACK_HOURS = 24;

/**
 * Validate required worker bindings and extract Turso & Firebase configuration.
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
    rawLookback === undefined || rawLookback === null || String(rawLookback).trim() === ""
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
 * Fetch earthquakes from the last 24h in Turso and replace the Firebase RTDB snapshot.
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

export default {
  async scheduled(controller, env) {
    const result = await syncEarthquakes(env);
    console.log(
      `Synced ${result.count} earthquake(s) from Turso to Firebase RTDB ${result.path} at ${result.updatedAtIso} (cron=${controller?.cron || "manual"})`
    );
  },

  async fetch() {
    return new Response("Not Found", { status: 404 });
  },
};
