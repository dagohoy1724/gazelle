const GITHUB_API_BASE = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";

/**
 * Validate required environment bindings and extract dispatch parameters.
 */
export function buildDispatchConfig(env) {
  const token = env?.GITHUB_TOKEN?.trim();
  if (!token) {
    throw new Error("Missing required GITHUB_TOKEN secret.");
  }

  const owner = env?.GITHUB_OWNER?.trim();
  const repo = env?.GITHUB_REPO?.trim();
  const workflowId = env?.GITHUB_WORKFLOW_ID?.trim();
  const ref = env?.GITHUB_REF?.trim() || "main";

  if (!owner || !repo || !workflowId) {
    throw new Error(
      "Missing required GitHub dispatch vars (GITHUB_OWNER, GITHUB_REPO, GITHUB_WORKFLOW_ID)."
    );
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
    token,
    owner,
    repo,
    workflowId,
    ref,
    inputs,
  };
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

  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${config.token}`,
      "Content-Type": "application/json",
      "User-Agent": "gazelle-cron-worker",
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
    },
    body: JSON.stringify({
      ref: config.ref,
      inputs: config.inputs,
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `GitHub workflow_dispatch failed (${response.status}): ${body}`
    );
  }
}

export default {
  async scheduled(controller, env) {
    const config = buildDispatchConfig(env);
    await dispatchWorkflow(config);
    console.log(
      `Dispatched ${config.owner}/${config.repo}/${config.workflowId}@${config.ref} (cron=${controller.cron || "manual"})`
    );
  },

  async fetch() {
    return new Response("Not Found", { status: 404 });
  },
};
