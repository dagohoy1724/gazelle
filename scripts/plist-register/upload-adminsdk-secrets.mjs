import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { PROJECT_ID_PATTERN, toServiceAccountSecretName } from "./plist.mjs";

const MAX_SECRET_BYTES = 5000;
const MAX_SOURCE_FILE_BYTES = 64 * 1024;

const USAGE = `Usage:
  node scripts/plist-register/upload-adminsdk-secrets.mjs --dir <directory> [options]

Options:
  --dir <path>         Directory containing Firebase Admin SDK JSON files (required)
  --worker-dir <path>  Cloudflare Worker directory containing wrangler.jsonc (default: .)
  --recursive          Scan subdirectories recursively
  --dry-run            Validate files and preview secret names without calling wrangler
  --allow-partial      Upload valid files even when duplicates or errors exist
  --help               Show this help text
`;

export function parseArgs(argv) {
  const options = {
    dir: null,
    workerDir: ".",
    recursive: false,
    dryRun: false,
    allowPartial: false,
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
      case "--worker-dir":
        options.workerDir = requireArgValue(argv, ++i, "--worker-dir");
        break;
      case "--recursive":
        options.recursive = true;
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--allow-partial":
        options.allowPartial = true;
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

export function scanServiceAccountFiles(rootDir, { recursive = false } = {}) {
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
      if (entry.isFile() && entry.name.toLowerCase().endsWith(".json")) {
        results.push(fullPath);
      }
    }
  };

  visit(rootDir);
  return results;
}

function validatePemPrivateKey(privateKey) {
  if (
    typeof privateKey !== "string" ||
    !/BEGIN [A-Z ]*PRIVATE KEY/.test(privateKey)
  ) {
    throw new Error("Missing or invalid PEM private_key.");
  }

  const body = privateKey
    .replace(/\\n/g, "")
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");

  if (!body || !/^[A-Za-z0-9+/]+={0,2}$/.test(body) || body.length % 4 !== 0) {
    throw new Error("private_key is not valid base64 PEM.");
  }
}

/**
 * Parse and validate a Firebase Admin SDK service account JSON file.
 * Never includes private key material in returned errors.
 */
export function parseServiceAccountFile(filePath) {
  const rawBuffer = readFileSync(filePath);
  if (rawBuffer.byteLength === 0) {
    throw new Error("File is empty.");
  }
  if (rawBuffer.byteLength > MAX_SOURCE_FILE_BYTES) {
    throw new Error(`File exceeds maximum size of ${MAX_SOURCE_FILE_BYTES} bytes.`);
  }

  let parsed;
  try {
    parsed = JSON.parse(rawBuffer.toString("utf8"));
  } catch {
    throw new Error("File is not valid JSON.");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Service account JSON must be an object.");
  }

  if (parsed.type !== undefined && parsed.type !== "service_account") {
    throw new Error(
      `Expected type 'service_account', got '${String(parsed.type)}'.`
    );
  }

  const rawProjectId = parsed.project_id;
  if (typeof rawProjectId !== "string" || !rawProjectId.trim()) {
    throw new Error("Missing or empty project_id.");
  }

  const projectId = rawProjectId.trim();
  if (!PROJECT_ID_PATTERN.test(projectId)) {
    throw new Error(
      `Invalid project_id '${projectId}'. Expected 3-63 lowercase letters, digits, or hyphens.`
    );
  }

  const clientEmail =
    typeof parsed.client_email === "string" ? parsed.client_email.trim() : "";
  if (!clientEmail || !clientEmail.includes("@")) {
    throw new Error("Missing or invalid client_email.");
  }

  validatePemPrivateKey(parsed.private_key);

  const minifiedJson = JSON.stringify(parsed);
  const bytes = Buffer.byteLength(minifiedJson, "utf8");
  if (bytes > MAX_SECRET_BYTES) {
    throw new Error(
      `Minified credential is ${bytes} bytes, exceeding Cloudflare Worker's ${MAX_SECRET_BYTES}-byte secret safety limit.`
    );
  }

  return {
    file: filePath,
    project_id: projectId,
    secret_name: toServiceAccountSecretName(projectId),
    bytes,
    payload: minifiedJson,
  };
}

/**
 * Scan and validate multiple Admin SDK JSON files, detecting duplicate project_ids.
 */
export function loadServiceAccountsFromFiles(filePaths) {
  const sortedPaths = [...filePaths].sort((a, b) => a.localeCompare(b));
  const seenProjects = new Map();
  const entries = [];
  const duplicates = [];
  const errors = [];

  for (const filePath of sortedPaths) {
    let parsed;
    try {
      parsed = parseServiceAccountFile(filePath);
    } catch (err) {
      errors.push({
        file: filePath,
        reason: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    if (seenProjects.has(parsed.project_id)) {
      duplicates.push({
        project_id: parsed.project_id,
        file: filePath,
        first_file: seenProjects.get(parsed.project_id),
      });
      continue;
    }

    seenProjects.set(parsed.project_id, filePath);
    entries.push(parsed);
  }

  return { entries, duplicates, errors };
}

export function formatReport(scan, { dryRun }) {
  const lines = [
    `Admin SDK secret scan summary (${dryRun ? "dry-run" : "upload"}):`,
    `- Valid: ${scan.entries.length}`,
    `- Duplicates: ${scan.duplicates.length}`,
    `- Errors: ${scan.errors.length}`,
  ];

  if (scan.entries.length > 0) {
    lines.push("", "Service account secrets:");
    for (const entry of scan.entries) {
      lines.push(
        `  [OK] ${entry.file} -> project_id=${entry.project_id} secret=${entry.secret_name} (${entry.bytes} bytes)`
      );
    }
  }

  if (scan.duplicates.length > 0) {
    lines.push("", "Duplicate project_id entries:");
    for (const dup of scan.duplicates) {
      lines.push(
        `  [DUP] ${dup.file} -> project_id=${dup.project_id} (already seen in ${dup.first_file})`
      );
    }
  }

  if (scan.errors.length > 0) {
    lines.push("", "Invalid or unreadable files:");
    for (const err of scan.errors) {
      lines.push(`  [ERR] ${err.file} -> ${err.reason}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export function uploadSecretViaWrangler(
  secretName,
  payload,
  { workerDir = ".", runCommand = spawnSync } = {}
) {
  const result = runCommand(
    "npx",
    ["wrangler", "secret", "put", secretName],
    {
      cwd: workerDir,
      input: payload,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    }
  );

  if (result.error) {
    throw new Error(
      `Failed to invoke wrangler for '${secretName}': ${result.error.message}`
    );
  }

  if (result.status !== 0) {
    const stderr = String(result.stderr || "").trim();
    const stdout = String(result.stdout || "").trim();
    const detail = (stderr || stdout || `exit code ${result.status}`).slice(
      0,
      300
    );
    throw new Error(`wrangler secret put ${secretName} failed: ${detail}`);
  }
}

export function runCli(
  argv,
  {
    runCommand = spawnSync,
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

  const files = scanServiceAccountFiles(options.dir, {
    recursive: options.recursive,
  });
  if (files.length === 0) {
    throw new Error(`No .json files found in '${options.dir}'.`);
  }

  const scan = loadServiceAccountsFromFiles(files);
  stdout(formatReport(scan, { dryRun: options.dryRun }));

  const hasIssues = scan.duplicates.length > 0 || scan.errors.length > 0;
  if (options.dryRun) {
    return {
      exitCode: hasIssues && !options.allowPartial ? 1 : 0,
      scan,
    };
  }

  if (scan.entries.length === 0) {
    stderr("No valid service account JSON files found; nothing uploaded.\n");
    return { exitCode: 1, scan };
  }

  if (hasIssues && !options.allowPartial) {
    stderr(
      "Aborting secret upload due to duplicates or invalid files. Fix them or re-run with --allow-partial.\n"
    );
    return { exitCode: 1, scan };
  }

  for (const entry of scan.entries) {
    uploadSecretViaWrangler(entry.secret_name, entry.payload, {
      workerDir: options.workerDir,
      runCommand,
    });
    stdout(`Uploaded ${entry.secret_name}\n`);
  }

  stdout(`\nUploaded ${scan.entries.length} secret(s) successfully.\n`);
  return { exitCode: 0, scan };
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  try {
    const { exitCode } = runCli(process.argv.slice(2));
    process.exitCode = exitCode;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
