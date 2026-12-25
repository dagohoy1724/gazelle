import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { extractProjectsFromFiles } from "./plist.mjs";

const DEFAULT_TOKEN_ENV = "ALLOCATOR_ADMIN_API_KEY";

const USAGE = `Usage:
  node scripts/plist-register/register-plists.mjs --dir <directory> [options]

Options:
  --dir <path>              Directory containing GoogleService-Info.plist files (required)
  --endpoint <url>          Worker registration URL (or set ALLOCATOR_REGISTER_URL)
  --token-env <NAME>        Env var holding admin Bearer token (default: ${DEFAULT_TOKEN_ENV})
  --database-urls <file>    Optional JSON file mapping PROJECT_ID -> RTDB URL
  --default-capacity <int>  Optional max_capacity applied to every entry
  --recursive               Scan subdirectories recursively
  --dry-run                 Preview extracted projects without sending to backend
  --allow-partial           Send valid projects even when duplicates or errors exist
  --allow-insecure-http     Allow http://localhost / 127.0.0.1 database URLs (local dev only)
  --output <file>           Write generated JSON payload to a file
  --help                    Show this help text
`;

export function parseArgs(argv) {
  const options = {
    dir: null,
    endpoint: null,
    tokenEnv: DEFAULT_TOKEN_ENV,
    databaseUrlsFile: null,
    defaultMaxCapacity: undefined,
    recursive: false,
    dryRun: false,
    allowPartial: false,
    allowInsecureHttp: false,
    outputFile: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--help":
      case "-h":
        options.help = true;
        break;
      case "--dir":
        options.dir = requireArgValue(argv, ++i, "--dir");
        break;
      case "--endpoint":
        options.endpoint = requireArgValue(argv, ++i, "--endpoint");
        break;
      case "--token-env":
        options.tokenEnv = requireArgValue(argv, ++i, "--token-env");
        break;
      case "--database-urls":
        options.databaseUrlsFile = requireArgValue(argv, ++i, "--database-urls");
        break;
      case "--default-capacity": {
        const raw = requireArgValue(argv, ++i, "--default-capacity");
        if (!/^\d+$/.test(raw)) {
          throw new Error(
            `Invalid --default-capacity '${raw}'. Must be a non-negative integer.`
          );
        }
        options.defaultMaxCapacity = Number.parseInt(raw, 10);
        break;
      }
      case "--recursive":
        options.recursive = true;
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--allow-partial":
        options.allowPartial = true;
        break;
      case "--allow-insecure-http":
        options.allowInsecureHttp = true;
        break;
      case "--output":
        options.outputFile = requireArgValue(argv, ++i, "--output");
        break;
      default:
        throw new Error(`Unknown option '${arg}'. Use --help for usage.`);
    }
  }

  return options;
}

function requireArgValue(argv, index, flag) {
  const value = argv[index];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`Missing value for ${flag}.`);
  }
  return value;
}

export function scanPlistFiles(rootDir, { recursive = false } = {}) {
  const stats = statSync(rootDir);
  if (!stats.isDirectory()) {
    throw new Error(`Target path '${rootDir}' is not a directory.`);
  }

  const results = [];
  const visit = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (recursive) {
          visit(fullPath);
        }
        continue;
      }
      if (entry.isFile() && entry.name.toLowerCase().endsWith(".plist")) {
        results.push(fullPath);
      }
    }
  };

  visit(rootDir);
  return results;
}

function loadDatabaseUrlMap(filePath) {
  if (!filePath) {
    return {};
  }

  const raw = readFileSync(filePath, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`--database-urls file '${filePath}' is not valid JSON.`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `--database-urls file '${filePath}' must contain a JSON object mapping PROJECT_ID to DATABASE_URL.`
    );
  }

  return parsed;
}

export function formatReport(extraction, { dryRun }) {
  const lines = [
    `Plist scan summary (${dryRun ? "dry-run" : "register"}):`,
    `- Processed: ${extraction.processed.length}`,
    `- Duplicates: ${extraction.duplicates.length}`,
    `- Errors: ${extraction.errors.length}`,
  ];

  if (extraction.processed.length > 0) {
    lines.push("", "Processed files:");
    for (const item of extraction.processed) {
      lines.push(
        `  [OK] ${item.file} -> project_id=${item.project_id} url=${item.database_url} secret=${item.secret_name}`
      );
    }
  }

  if (extraction.duplicates.length > 0) {
    lines.push("", "Duplicate PROJECT_ID entries:");
    for (const dup of extraction.duplicates) {
      lines.push(
        `  [DUP] ${dup.file} -> project_id=${dup.project_id} (already seen in ${dup.first_file})`
      );
    }
  }

  if (extraction.errors.length > 0) {
    lines.push("", "Invalid or unreadable files:");
    for (const err of extraction.errors) {
      lines.push(`  [ERR] ${err.file} -> ${err.reason}`);
    }
  }

  lines.push(
    "",
    "Note: GoogleService-Info.plist contains client config only. Provision each project's Admin SDK service account JSON separately as a Cloudflare Worker secret."
  );

  return `${lines.join("\n")}\n`;
}

export async function registerPayload(
  endpoint,
  payload,
  { authToken, allowInsecureHttp = false, fetchImpl = fetch } = {}
) {
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error(`Invalid registration endpoint URL '${endpoint}'.`);
  }

  const isLocalHttp =
    allowInsecureHttp &&
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");

  if (parsed.protocol !== "https:" && !isLocalHttp) {
    throw new Error(
      `Unsupported registration endpoint '${endpoint}'. Must use https:// (or pass --allow-insecure-http for localhost).`
    );
  }

  if (!authToken || !authToken.trim()) {
    throw new Error("Missing admin authentication token for registration.");
  }

  const response = await fetchImpl(parsed.toString(), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${authToken.trim()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  const rawBody = await response.text();
  let responseData = null;
  if (rawBody) {
    try {
      responseData = JSON.parse(rawBody);
    } catch {
      responseData = null;
    }
  }

  if (!response.ok) {
    const detail =
      responseData?.error?.message ||
      rawBody.trim().slice(0, 300) ||
      response.statusText;
    throw new Error(
      `Registration request failed (${response.status}): ${detail}`
    );
  }

  return responseData;
}

export async function runCli(
  argv,
  {
    env = process.env,
    fetchImpl = fetch,
    stdout = (text) => process.stdout.write(text),
    stderr = (text) => process.stderr.write(text),
  } = {}
) {
  const options = parseArgs(argv);
  if (options.help) {
    stdout(USAGE);
    return { exitCode: 0 };
  }

  if (!options.dir) {
    throw new Error("Missing required --dir option. Use --help for usage.");
  }

  const databaseUrlMap = loadDatabaseUrlMap(options.databaseUrlsFile);
  const files = scanPlistFiles(options.dir, { recursive: options.recursive });
  if (files.length === 0) {
    throw new Error(`No .plist files found in '${options.dir}'.`);
  }

  const extraction = extractProjectsFromFiles(files, {
    databaseUrlMap,
    defaultMaxCapacity: options.defaultMaxCapacity,
    allowInsecureHttp: options.allowInsecureHttp,
  });

  stdout(formatReport(extraction, { dryRun: options.dryRun }));

  if (options.outputFile) {
    writeFileSync(
      options.outputFile,
      `${JSON.stringify(extraction.payload, null, 2)}\n`,
      "utf8"
    );
    stdout(`Wrote JSON payload to ${options.outputFile}\n`);
  }

  const hasIssues =
    extraction.duplicates.length > 0 || extraction.errors.length > 0;

  if (options.dryRun) {
    stdout(`\nGenerated JSON payload:\n${JSON.stringify(extraction.payload, null, 2)}\n`);
    return {
      exitCode: hasIssues && !options.allowPartial ? 1 : 0,
      extraction,
    };
  }

  if (extraction.payload.projects.length === 0) {
    stderr("No valid projects extracted; nothing sent to backend.\n");
    return { exitCode: 1, extraction };
  }

  if (hasIssues && !options.allowPartial) {
    stderr(
      "Aborting registration due to duplicates or invalid files. Fix them or re-run with --allow-partial.\n"
    );
    return { exitCode: 1, extraction };
  }

  const endpoint = (options.endpoint || env?.ALLOCATOR_REGISTER_URL || "").trim();
  if (!endpoint) {
    throw new Error(
      "Missing --endpoint (or ALLOCATOR_REGISTER_URL env var). Use --dry-run to preview without sending."
    );
  }

  const authToken = env?.[options.tokenEnv]?.trim();
  if (!authToken) {
    throw new Error(
      `Missing admin token in environment variable '${options.tokenEnv}'.`
    );
  }

  const response = await registerPayload(endpoint, extraction.payload, {
    authToken,
    allowInsecureHttp: options.allowInsecureHttp,
    fetchImpl,
  });

  stdout(
    `\nRegistration succeeded: registered=${response?.registered ?? extraction.payload.projects.length} created=${response?.created ?? "?"} updated=${response?.updated ?? "?"}\n`
  );

  return { exitCode: 0, extraction, response };
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  runCli(process.argv.slice(2))
    .then(({ exitCode }) => {
      process.exitCode = exitCode;
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
