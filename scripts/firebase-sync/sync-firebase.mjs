import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import {
  buildEarthquakesPayload,
  getServiceAccountAccessToken,
  replaceEarthquakesInFirebase,
} from "./firebase.mjs";
import {
  fetchRecentEarthquakes,
  normalizeTursoPipelineUrl,
} from "../lib/turso.mjs";

const DEFAULT_DB_PATH = "/earthquakes";
const DEFAULT_LOOKBACK_HOURS = 24;
const ERROR_PREVIEW_LIMIT = 300;

function isLoopbackHost(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost";
}

function validateHttpUrl(rawUrl, label, { allowInsecureLocalHttp = true } = {}) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid ${label} '${rawUrl}'.`);
  }

  const isLocalHttp =
    allowInsecureLocalHttp &&
    parsed.protocol === "http:" &&
    isLoopbackHost(parsed.hostname);

  if (parsed.protocol !== "https:" && !isLocalHttp) {
    throw new Error(`Unsupported ${label} '${rawUrl}'. Must use https://.`);
  }

  return parsed.toString();
}

/**
 * Validate required environment variables and extract Turso, Allocator discovery, & Firebase configuration.
 */
export function buildSyncConfig(env) {
  const tursoDatabaseUrl = env?.TURSO_DATABASE_URL?.trim();
  if (!tursoDatabaseUrl) {
    throw new Error("Missing required TURSO_DATABASE_URL binding.");
  }
  normalizeTursoPipelineUrl(tursoDatabaseUrl);

  const allocatorSyncUrlRaw = env?.ALLOCATOR_SYNC_URL?.trim() || "";
  const allocatorSyncApiKey = env?.ALLOCATOR_SYNC_API_KEY?.trim() || "";
  const firebaseDatabaseUrl = env?.FIREBASE_DATABASE_URL?.trim() || "";

  let allocator = null;
  if (allocatorSyncUrlRaw) {
    const syncUrl = validateHttpUrl(allocatorSyncUrlRaw, "ALLOCATOR_SYNC_URL");
    if (!allocatorSyncApiKey) {
      throw new Error(
        "Missing required ALLOCATOR_SYNC_API_KEY when ALLOCATOR_SYNC_URL is set."
      );
    }
    const rawIncludeTokens = String(
      env?.ALLOCATOR_SYNC_INCLUDE_TOKENS ?? "true"
    )
      .trim()
      .toLowerCase();
    allocator = {
      syncUrl,
      apiKey: allocatorSyncApiKey,
      includeTokens: rawIncludeTokens !== "false",
    };
  } else if (!firebaseDatabaseUrl) {
    throw new Error(
      "Missing required ALLOCATOR_SYNC_URL or FIREBASE_DATABASE_URL binding."
    );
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
    allocator,
    firebase: {
      databaseUrl: firebaseDatabaseUrl || null,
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
 * Fetch RTDB target URLs (and optional short-lived OAuth2 tokens) from the allocator Worker.
 */
export async function fetchSyncTargets(
  allocatorConfig,
  { fetchImpl = fetch } = {}
) {
  const requestUrl = new URL(allocatorConfig.syncUrl);
  if (allocatorConfig.includeTokens) {
    requestUrl.searchParams.set("include_tokens", "true");
  }

  const response = await fetchImpl(requestUrl.toString(), {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${allocatorConfig.apiKey}`,
    },
  });

  if (!response.ok) {
    const detail = (await response.text()).trim().slice(0, ERROR_PREVIEW_LIMIT);
    throw new Error(
      `Allocator sync targets request failed (${response.status}): ${detail}`
    );
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("Allocator sync targets response was not valid JSON.");
  }

  if (!Array.isArray(data?.targets) || data.targets.length === 0) {
    throw new Error("Allocator sync targets response contained no targets.");
  }

  const seenProjectIds = new Set();
  const targets = [];
  for (const item of data.targets) {
    const projectId =
      typeof item?.project_id === "string" ? item.project_id.trim() : "";
    const databaseUrlRaw =
      typeof item?.database_url === "string" ? item.database_url.trim() : "";

    if (!projectId || !databaseUrlRaw) {
      throw new Error(
        "Each allocator sync target must include non-empty project_id and database_url."
      );
    }
    if (seenProjectIds.has(projectId)) {
      throw new Error(
        `Allocator sync targets response contained duplicate project_id '${projectId}'.`
      );
    }
    seenProjectIds.add(projectId);

    const accessToken =
      typeof item?.access_token === "string" && item.access_token.trim()
        ? item.access_token.trim()
        : null;
    const tokenError =
      typeof item?.token_error === "string" && item.token_error.trim()
        ? item.token_error.trim()
        : null;

    targets.push({
      projectId,
      databaseUrl: validateHttpUrl(
        databaseUrlRaw,
        `database_url for '${projectId}'`
      ),
      ...(accessToken ? { accessToken } : {}),
      ...(tokenError ? { tokenError } : {}),
    });
  }

  return targets;
}

async function resolveSyncTargets(config, { fetchImpl }) {
  if (config.allocator) {
    return fetchSyncTargets(config.allocator, { fetchImpl });
  }
  return [
    {
      projectId: "default",
      databaseUrl: config.firebase.databaseUrl,
    },
  ];
}

async function fanOutPayloadToTargets(
  targets,
  firebaseConfig,
  payload,
  { nowMs, fetchImpl }
) {
  const needsSharedServiceAccountToken =
    Boolean(firebaseConfig.serviceAccountJson) &&
    targets.some((target) => !target.accessToken && !target.tokenError);

  // Pre-warm the shared OAuth2 token once if any target relies on the fallback service account.
  if (needsSharedServiceAccountToken) {
    await getServiceAccountAccessToken(firebaseConfig.serviceAccountJson, {
      nowMs,
      fetchImpl,
    });
  }

  const settled = await Promise.allSettled(
    targets.map(async (target) => {
      if (target.tokenError && !target.accessToken) {
        throw new Error(`Allocator token error: ${target.tokenError}`);
      }

      return replaceEarthquakesInFirebase(
        {
          ...firebaseConfig,
          databaseUrl: target.databaseUrl,
          accessToken: target.accessToken || null,
        },
        payload,
        { nowMs, fetchImpl }
      );
    })
  );

  return settled.map((outcome, index) => {
    const target = targets[index];
    if (outcome.status === "fulfilled") {
      return {
        projectId: target.projectId,
        databaseUrl: target.databaseUrl,
        ok: true,
      };
    }
    const reason =
      outcome.reason instanceof Error
        ? outcome.reason.message
        : String(outcome.reason);
    return {
      projectId: target.projectId,
      databaseUrl: target.databaseUrl,
      ok: false,
      error: reason,
    };
  });
}

function buildPartialFailureError(failedTargets) {
  const summary = failedTargets
    .map((target) => `${target.projectId}: ${target.error}`)
    .join("; ");
  return new Error(`One or more Firebase RTDB syncs failed: ${summary}`);
}

/**
 * Determine which Firebase RTDB authentication mode is configured without exposing secrets.
 */
export function resolveAuthMode(firebaseConfig, targets = []) {
  if (targets.some((target) => Boolean(target?.accessToken))) {
    return "allocator-oauth2";
  }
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

  if (Array.isArray(result.targets) && result.targets.length > 0) {
    lines.push(
      `- **Targets succeeded:** ${result.succeededCount}/${result.targets.length}`
    );
    lines.push("", "| Project ID | Status | Detail |", "| --- | --- | --- |");
    for (const target of result.targets) {
      const status = target.ok ? "ok" : "failed";
      const detail = target.ok ? `\`${target.databaseUrl}\`` : target.error.replaceAll("|", "\\|");
      lines.push(`| \`${target.projectId}\` | \`${status}\` | ${detail} |`);
    }
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Execute one Turso-to-Firebase RTDB sync across all resolved targets and return summary details.
 */
export async function runFirebaseSync(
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

  const targets = await resolveSyncTargets(config, { fetchImpl });
  const authMode = resolveAuthMode(config.firebase, targets);
  const targetResults = await fanOutPayloadToTargets(
    targets,
    config.firebase,
    payload,
    { nowMs, fetchImpl }
  );
  const failedTargets = targetResults.filter((target) => !target.ok);

  const result = {
    count: earthquakes.length,
    cutoffMs,
    updatedAtIso: payload.updated_at_iso,
    path: config.firebase.dbPath,
    targets: targetResults,
    succeededCount: targetResults.length - failedTargets.length,
    failedCount: failedTargets.length,
  };

  return {
    result,
    authMode,
    lookbackHours: config.lookbackHours,
    failedTargets,
    summaryMarkdown: formatMarkdownSummary({
      result,
      lookbackHours: config.lookbackHours,
      authMode,
    }),
  };
}

/**
 * Fetch earthquakes from Turso and replace the snapshot on all configured Firebase RTDB instances.
 */
export async function syncEarthquakes(
  env,
  { nowMs = Date.now(), fetchImpl = fetch } = {}
) {
  const { result, failedTargets } = await runFirebaseSync(env, {
    nowMs,
    fetchImpl,
  });
  if (failedTargets.length > 0) {
    throw buildPartialFailureError(failedTargets);
  }
  return result;
}

async function main() {
  const { summaryMarkdown, failedTargets } = await runFirebaseSync(process.env);
  process.stdout.write(summaryMarkdown);

  const summaryPath = process.env.GITHUB_STEP_SUMMARY?.trim() || null;
  if (summaryPath) {
    appendFileSync(summaryPath, summaryMarkdown, "utf8");
  }

  if (failedTargets.length > 0) {
    throw buildPartialFailureError(failedTargets);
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
