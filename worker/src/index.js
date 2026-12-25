const GITHUB_API_BASE = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";

function buildBaseDispatchConfig(env) {
  const token = env?.GITHUB_TOKEN?.trim();
  if (!token) {
    throw new Error("Missing required GITHUB_TOKEN secret.");
  }

  const owner = env?.GITHUB_OWNER?.trim();
  const repo = env?.GITHUB_REPO?.trim();
  const ref = env?.GITHUB_REF?.trim() || "main";

  if (!owner || !repo) {
    throw new Error(
      "Missing required GitHub dispatch vars (GITHUB_OWNER, GITHUB_REPO)."
    );
  }

  return { token, owner, repo, ref };
}

/**
 * Validate required environment bindings and extract scrape dispatch parameters.
 */
export function buildDispatchConfig(env) {
  const base = buildBaseDispatchConfig(env);
  const workflowId = env?.GITHUB_WORKFLOW_ID?.trim();
  if (!workflowId) {
    throw new Error("Missing required GitHub dispatch var GITHUB_WORKFLOW_ID.");
  }

  const source = env?.SCRAPE_SOURCE?.trim() || "all";
  const feed = env?.SCRAPE_FEED?.trim() || "";
  const format = env?.SCRAPE_FORMAT?.trim() || "json";

  const inputs = {
    source,
    format,
  };
  if (feed) {
    inputs.feed = feed;
  }

  return {
    ...base,
    workflowId,
    inputs,
  };
}

/**
 * Build optional Firebase sync dispatch config when SYNC_WORKFLOW_ID is set.
 */
export function buildSyncDispatchConfig(env) {
  const workflowId = env?.SYNC_WORKFLOW_ID?.trim();
  if (!workflowId) {
    return null;
  }

  const base = buildBaseDispatchConfig(env);
  const dbPath = env?.SYNC_DB_PATH?.trim() || "";
  const rawLookback = env?.SYNC_LOOKBACK_HOURS;
  const lookbackHours =
    rawLookback === undefined || rawLookback === null
      ? ""
      : String(rawLookback).trim();

  if (lookbackHours) {
    const parsed = Number(lookbackHours);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(
        `Invalid SYNC_LOOKBACK_HOURS '${rawLookback}'. Must be a positive number.`
      );
    }
  }

  const inputs = {};
  if (dbPath) {
    inputs.db_path = dbPath;
  }
  if (lookbackHours) {
    inputs.lookback_hours = lookbackHours;
  }

  return {
    ...base,
    workflowId,
    inputs,
  };
}

/**
 * Build dispatch configs for all configured workflows (scrape and optional Firebase sync).
 */
export function buildDispatchConfigs(env) {
  const configs = [buildDispatchConfig(env)];
  const syncConfig = buildSyncDispatchConfig(env);
  if (syncConfig) {
    configs.push(syncConfig);
  }
  return configs;
}

/**
 * Trigger a GitHub Actions workflow_dispatch event for the configured workflow.
 */
export async function dispatchWorkflow(config, fetchImpl = fetch) {
  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(
    config.owner
  )}/${encodeURIComponent(config.repo)}/actions/workflows/${encodeURIComponent(
    config.workflowId
  )}/dispatches`;

  const payload = { ref: config.ref };
  if (config.inputs && Object.keys(config.inputs).length > 0) {
    payload.inputs = config.inputs;
  }

  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${config.token}`,
      "Content-Type": "application/json",
      "User-Agent": "gazelle-cron-worker",
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `GitHub workflow_dispatch failed (${response.status}): ${body}`
    );
  }
}

/**
 * Dispatch every configured workflow independently so one failure does not block the other.
 */
export async function dispatchConfiguredWorkflows(
  env,
  { cron = "manual", fetchImpl = fetch } = {}
) {
  const configs = buildDispatchConfigs(env);
  const results = await Promise.allSettled(
    configs.map((config) => dispatchWorkflow(config, fetchImpl))
  );

  const failures = [];
  results.forEach((result, index) => {
    const config = configs[index];
    if (result.status === "fulfilled") {
      console.log(
        `Dispatched ${config.owner}/${config.repo}/${config.workflowId}@${config.ref} (cron=${cron})`
      );
      return;
    }

    const reason =
      result.reason instanceof Error
        ? result.reason.message
        : String(result.reason);
    console.error(
      `Failed to dispatch ${config.owner}/${config.repo}/${config.workflowId}@${config.ref}: ${reason}`
    );
    failures.push(`${config.workflowId}: ${reason}`);
  });

  if (failures.length > 0) {
    throw new Error(
      `One or more workflow dispatches failed: ${failures.join("; ")}`
    );
  }

  return configs.map((config) => config.workflowId);
}

export default {
  async scheduled(controller, env) {
    await dispatchConfiguredWorkflows(env, {
      cron: controller?.cron || "manual",
    });
  },

  async fetch() {
    return new Response("Not Found", { status: 404 });
  },
};
