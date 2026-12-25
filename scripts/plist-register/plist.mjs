import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

const BINARY_PLIST_MAGIC = Buffer.from("bplist00", "ascii");
const MAX_PLIST_BYTES = 1024 * 1024;
const MAX_NESTING_DEPTH = 32;

const SAFE_CLIENT_FIELD_MAP = Object.freeze({
  API_KEY: "api_key",
  GOOGLE_APP_ID: "google_app_id",
  GCM_SENDER_ID: "gcm_sender_id",
  BUNDLE_ID: "bundle_id",
  STORAGE_BUCKET: "storage_bucket",
  CLIENT_ID: "client_id",
});

const SAFE_METADATA_BOOLEAN_KEYS = Object.freeze([
  "IS_ADS_ENABLED",
  "IS_ANALYTICS_ENABLED",
  "IS_APPINVITE_ENABLED",
  "IS_GCM_ENABLED",
  "IS_SIGNIN_ENABLED",
]);

function decodeXmlEntities(text) {
  return text.replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|apos|quot);/g,
    (match, entity) => {
      switch (entity) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "apos":
          return "'";
        case "quot":
          return '"';
        default: {
          const codePoint = entity.startsWith("#x")
            ? Number.parseInt(entity.slice(2), 16)
            : Number.parseInt(entity.slice(1), 10);
          if (
            !Number.isInteger(codePoint) ||
            codePoint < 0 ||
            codePoint > 0x10ffff
          ) {
            throw new Error(`Invalid XML numeric entity '${match}'.`);
          }
          return String.fromCodePoint(codePoint);
        }
      }
    }
  );
}

function tokenizeXml(xml) {
  if (/<!ENTITY\b/i.test(xml)) {
    throw new Error("XML entity declarations are not permitted in plist files.");
  }

  const tokens = [];
  let cursor = 0;

  while (cursor < xml.length) {
    const nextTagStart = xml.indexOf("<", cursor);
    if (nextTagStart === -1) {
      const trailing = xml.slice(cursor);
      if (trailing) {
        tokens.push({ type: "text", value: decodeXmlEntities(trailing) });
      }
      break;
    }

    if (nextTagStart > cursor) {
      const text = xml.slice(cursor, nextTagStart);
      tokens.push({ type: "text", value: decodeXmlEntities(text) });
    }

    if (xml.startsWith("<!--", nextTagStart)) {
      const end = xml.indexOf("-->", nextTagStart + 4);
      if (end === -1) {
        throw new Error("Unterminated XML comment in plist.");
      }
      cursor = end + 3;
      continue;
    }

    if (xml.startsWith("<![CDATA[", nextTagStart)) {
      const end = xml.indexOf("]]>", nextTagStart + 9);
      if (end === -1) {
        throw new Error("Unterminated CDATA section in plist.");
      }
      tokens.push({
        type: "text",
        value: xml.slice(nextTagStart + 9, end),
      });
      cursor = end + 3;
      continue;
    }

    if (xml.startsWith("<?", nextTagStart)) {
      const end = xml.indexOf("?>", nextTagStart + 2);
      if (end === -1) {
        throw new Error("Unterminated XML processing instruction in plist.");
      }
      cursor = end + 2;
      continue;
    }

    if (xml.startsWith("<!DOCTYPE", nextTagStart)) {
      const end = xml.indexOf(">", nextTagStart + 9);
      if (end === -1) {
        throw new Error("Unterminated DOCTYPE declaration in plist.");
      }
      cursor = end + 1;
      continue;
    }

    const tagEnd = xml.indexOf(">", nextTagStart + 1);
    if (tagEnd === -1) {
      throw new Error("Unterminated XML tag in plist.");
    }

    const rawTag = xml.slice(nextTagStart + 1, tagEnd).trim();
    if (!rawTag) {
      throw new Error("Empty XML tag in plist.");
    }

    if (rawTag.startsWith("/")) {
      const name = rawTag.slice(1).trim();
      if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) {
        throw new Error(`Invalid closing tag '</${rawTag.slice(1)}>'.`);
      }
      tokens.push({ type: "close", name });
    } else if (rawTag.endsWith("/")) {
      const name = rawTag.slice(0, -1).trim().split(/\s+/)[0];
      if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) {
        throw new Error(`Invalid self-closing tag '<${rawTag}>'.`);
      }
      tokens.push({ type: "self", name });
    } else {
      const name = rawTag.split(/\s+/)[0];
      if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) {
        throw new Error(`Invalid opening tag '<${rawTag}>'.`);
      }
      tokens.push({ type: "open", name });
    }

    cursor = tagEnd + 1;
  }

  return tokens;
}

function skipWhitespaceText(tokens, state) {
  while (
    state.index < tokens.length &&
    tokens[state.index].type === "text" &&
    tokens[state.index].value.trim() === ""
  ) {
    state.index += 1;
  }
}

function readSimpleTagText(tokens, state, tagName) {
  let content = "";
  while (state.index < tokens.length) {
    const token = tokens[state.index];
    if (token.type === "text") {
      content += token.value;
      state.index += 1;
      continue;
    }
    if (token.type === "close" && token.name === tagName) {
      state.index += 1;
      return content;
    }
    throw new Error(`Unexpected token inside <${tagName}> element.`);
  }
  throw new Error(`Unclosed <${tagName}> element.`);
}

function parseValue(tokens, state, depth) {
  if (depth > MAX_NESTING_DEPTH) {
    throw new Error(`Plist nesting exceeds maximum depth of ${MAX_NESTING_DEPTH}.`);
  }

  skipWhitespaceText(tokens, state);
  const token = tokens[state.index];
  if (!token) {
    throw new Error("Unexpected end of plist XML.");
  }

  if (token.type === "self") {
    state.index += 1;
    switch (token.name) {
      case "true":
        return true;
      case "false":
        return false;
      case "string":
      case "date":
      case "data":
        return "";
      case "dict":
        return {};
      case "array":
        return [];
      default:
        throw new Error(`Unsupported self-closing plist tag '<${token.name}/>'.`);
    }
  }

  if (token.type !== "open") {
    throw new Error(`Unexpected XML token '${token.name ?? token.type}'.`);
  }

  state.index += 1;

  switch (token.name) {
    case "string":
    case "date":
    case "data":
      return readSimpleTagText(tokens, state, token.name);
    case "integer": {
      const raw = readSimpleTagText(tokens, state, "integer").trim();
      if (!/^-?\d+$/.test(raw)) {
        throw new Error(`Invalid plist <integer> value '${raw}'.`);
      }
      return Number.parseInt(raw, 10);
    }
    case "real": {
      const raw = readSimpleTagText(tokens, state, "real").trim();
      const num = Number(raw);
      if (!Number.isFinite(num)) {
        throw new Error(`Invalid plist <real> value '${raw}'.`);
      }
      return num;
    }
    case "true":
      readSimpleTagText(tokens, state, "true");
      return true;
    case "false":
      readSimpleTagText(tokens, state, "false");
      return false;
    case "array": {
      const items = [];
      while (true) {
        skipWhitespaceText(tokens, state);
        const next = tokens[state.index];
        if (!next) {
          throw new Error("Unclosed <array> element.");
        }
        if (next.type === "close" && next.name === "array") {
          state.index += 1;
          return items;
        }
        items.push(parseValue(tokens, state, depth + 1));
      }
    }
    case "dict": {
      const result = Object.create(null);
      while (true) {
        skipWhitespaceText(tokens, state);
        const keyToken = tokens[state.index];
        if (!keyToken) {
          throw new Error("Unclosed <dict> element.");
        }
        if (keyToken.type === "close" && keyToken.name === "dict") {
          state.index += 1;
          return { ...result };
        }
        if (keyToken.type !== "open" || keyToken.name !== "key") {
          throw new Error(`Expected <key> inside <dict>, got '${keyToken.name ?? keyToken.type}'.`);
        }
        state.index += 1;
        const key = readSimpleTagText(tokens, state, "key");
        result[key] = parseValue(tokens, state, depth + 1);
      }
    }
    default:
      throw new Error(`Unsupported plist tag '<${token.name}>'.`);
  }
}

/**
 * Parse an Apple XML Property List string into a JavaScript object.
 */
export function parseXmlPlist(xmlText) {
  if (typeof xmlText !== "string" || !xmlText.trim()) {
    throw new Error("Plist content is empty.");
  }

  const tokens = tokenizeXml(xmlText);
  const state = { index: 0 };
  skipWhitespaceText(tokens, state);

  const root = tokens[state.index];
  if (!root || root.type !== "open" || root.name !== "plist") {
    throw new Error("Missing <plist> root element.");
  }
  state.index += 1;

  const value = parseValue(tokens, state, 0);
  skipWhitespaceText(tokens, state);

  const closing = tokens[state.index];
  if (!closing || closing.type !== "close" || closing.name !== "plist") {
    throw new Error("Missing closing </plist> element.");
  }
  state.index += 1;
  skipWhitespaceText(tokens, state);

  if (state.index < tokens.length) {
    throw new Error("Unexpected trailing content after </plist>.");
  }

  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Root element inside <plist> must be a <dict>.");
  }

  return value;
}

export function isBinaryPlist(buffer) {
  return (
    Buffer.isBuffer(buffer) &&
    buffer.length >= BINARY_PLIST_MAGIC.length &&
    buffer.subarray(0, BINARY_PLIST_MAGIC.length).equals(BINARY_PLIST_MAGIC)
  );
}

/**
 * Read and parse a plist file (XML directly, or binary plist via macOS `plutil`).
 */
export function readPlistFile(filePath, { convertBinaryPlist = null } = {}) {
  const rawBuffer = readFileSync(filePath);
  if (rawBuffer.byteLength === 0) {
    throw new Error("File is empty.");
  }
  if (rawBuffer.byteLength > MAX_PLIST_BYTES) {
    throw new Error(`File exceeds maximum size of ${MAX_PLIST_BYTES} bytes.`);
  }

  if (isBinaryPlist(rawBuffer)) {
    const converter =
      convertBinaryPlist ??
      ((targetPath) => {
        try {
          return execFileSync("plutil", ["-convert", "xml1", "-o", "-", targetPath], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          });
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          throw new Error(
            `Binary plist conversion via plutil failed (${detail}). Provide XML plist files or run on macOS.`
          );
        }
      });

    return parseXmlPlist(converter(filePath));
  }

  return parseXmlPlist(rawBuffer.toString("utf8"));
}

function validateDatabaseUrl(rawUrl, { allowInsecureHttp = false } = {}) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error(
      "Missing DATABASE_URL (not found in plist and not supplied via --database-urls)."
    );
  }

  const trimmed = rawUrl.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid DATABASE_URL '${trimmed}'.`);
  }

  const isLocalHttp =
    allowInsecureHttp &&
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");

  if ((parsed.protocol !== "https:" && !isLocalHttp) || !parsed.hostname) {
    throw new Error(`Unsupported DATABASE_URL '${trimmed}'. Must use https://.`);
  }

  if (parsed.username || parsed.password) {
    throw new Error("DATABASE_URL must not contain embedded credentials.");
  }

  if (parsed.pathname.endsWith(".json")) {
    throw new Error("DATABASE_URL must be the RTDB root URL, not a .json path.");
  }

  parsed.hash = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/, "") || "/";
  const normalized = parsed.toString();
  return parsed.pathname === "/" && !parsed.search
    ? normalized.replace(/\/$/, "")
    : normalized;
}

function extractValidatedProjectId(plistDict) {
  if (!plistDict || typeof plistDict !== "object" || Array.isArray(plistDict)) {
    throw new Error("Parsed plist root must be a dictionary.");
  }

  const rawProjectId = plistDict.PROJECT_ID;
  if (typeof rawProjectId !== "string" || !rawProjectId.trim()) {
    throw new Error("Missing or empty PROJECT_ID.");
  }

  const projectId = rawProjectId.trim();
  if (!PROJECT_ID_PATTERN.test(projectId)) {
    throw new Error(
      `Invalid PROJECT_ID '${projectId}'. Expected 3-63 lowercase letters, digits, or hyphens.`
    );
  }

  return projectId;
}

/**
 * Extract validated, strictly non-secret Firebase client config from a parsed plist dict.
 */
export function extractProjectFromPlist(
  plistDict,
  {
    databaseUrlMap = {},
    defaultMaxCapacity = undefined,
    allowInsecureHttp = false,
  } = {}
) {
  const projectId = extractValidatedProjectId(plistDict);

  const rawDatabaseUrl =
    typeof plistDict.DATABASE_URL === "string" && plistDict.DATABASE_URL.trim()
      ? plistDict.DATABASE_URL
      : databaseUrlMap?.[projectId];

  const databaseUrl = validateDatabaseUrl(rawDatabaseUrl, {
    allowInsecureHttp,
  });

  const entry = {
    project_id: projectId,
    database_url: databaseUrl,
  };

  for (const [plistKey, payloadKey] of Object.entries(SAFE_CLIENT_FIELD_MAP)) {
    const rawValue = plistDict[plistKey];
    if (typeof rawValue === "string" && rawValue.trim()) {
      entry[payloadKey] = rawValue.trim();
    }
  }

  const metadata = {};
  for (const boolKey of SAFE_METADATA_BOOLEAN_KEYS) {
    if (typeof plistDict[boolKey] === "boolean") {
      metadata[boolKey] = plistDict[boolKey];
    }
  }
  if (Object.keys(metadata).length > 0) {
    entry.plist_metadata = metadata;
  }

  if (defaultMaxCapacity !== undefined) {
    entry.max_capacity = defaultMaxCapacity;
  }

  return entry;
}

/**
 * Derive the expected Cloudflare Worker secret binding name for a PROJECT_ID.
 */
export function toServiceAccountSecretName(projectId) {
  return `FIREBASE_SA_${projectId.toUpperCase().replaceAll("-", "_")}`;
}

/**
 * Process a sorted list of plist file paths, detecting duplicate PROJECT_IDs
 * across all readable files regardless of filename order or missing optional fields.
 */
export function extractProjectsFromFiles(filePaths, options = {}) {
  const sortedPaths = [...filePaths].sort((a, b) => a.localeCompare(b));
  const groupsByProjectId = new Map();
  const projects = [];
  const processed = [];
  const duplicates = [];
  const errors = [];

  for (const filePath of sortedPaths) {
    let plistDict;
    try {
      plistDict = readPlistFile(filePath, {
        convertBinaryPlist: options.convertBinaryPlist,
      });
    } catch (err) {
      errors.push({
        file: filePath,
        reason: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    let projectId;
    try {
      projectId = extractValidatedProjectId(plistDict);
    } catch (err) {
      errors.push({
        file: filePath,
        reason: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    let project = null;
    let extractError = null;
    try {
      project = extractProjectFromPlist(plistDict, options);
    } catch (err) {
      extractError = err instanceof Error ? err.message : String(err);
    }

    if (!groupsByProjectId.has(projectId)) {
      groupsByProjectId.set(projectId, []);
    }
    groupsByProjectId.get(projectId).push({
      file: filePath,
      projectId,
      project,
      extractError,
    });
  }

  for (const [projectId, group] of groupsByProjectId.entries()) {
    const primary = group.find((item) => item.project !== null) ?? null;

    if (primary) {
      projects.push(primary.project);
      processed.push({
        file: primary.file,
        project_id: primary.project.project_id,
        database_url: primary.project.database_url,
        secret_name: toServiceAccountSecretName(primary.project.project_id),
      });

      for (const candidate of group) {
        if (candidate === primary) {
          continue;
        }
        duplicates.push({
          project_id: projectId,
          file: candidate.file,
          first_file: primary.file,
        });
      }
      continue;
    }

    const firstInvalid = group[0];
    errors.push({
      file: firstInvalid.file,
      reason: firstInvalid.extractError,
    });
    for (const candidate of group.slice(1)) {
      duplicates.push({
        project_id: projectId,
        file: candidate.file,
        first_file: firstInvalid.file,
      });
    }
  }

  return {
    payload: { projects },
    processed,
    duplicates,
    errors,
  };
}
