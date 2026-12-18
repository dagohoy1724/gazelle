const MS_PER_HOUR = 60 * 60 * 1000;
const ERROR_PREVIEW_LIMIT = 300;

const SCHEME_MAP = {
  "libsql:": "https:",
  "https:": "https:",
  "http:": "http:",
  "wss:": "https:",
  "ws:": "http:",
};

export const EARTHQUAKE_COLUMNS = [
  "id",
  "title",
  "place",
  "magnitude",
  "mag_type",
  "time_ms",
  "time_iso",
  "updated_ms",
  "updated_iso",
  "longitude",
  "latitude",
  "depth_km",
  "url",
  "detail_url",
  "status",
  "tsunami",
  "significance",
  "felt",
  "cdi",
  "mmi",
  "alert",
  "net",
  "code",
  "ids",
  "sources",
  "types",
  "nst",
  "dmin",
  "rms",
  "gap",
  "event_type",
  "feed_id",
  "scraped_at_iso",
];

const RECENT_EARTHQUAKES_SQL = `
SELECT ${EARTHQUAKE_COLUMNS.join(", ")}
FROM earthquakes
WHERE time_ms >= ?
ORDER BY time_ms DESC, id ASC
`.trim();

/**
 * Convert a Turso database URL into its Hrana v2 HTTP pipeline endpoint.
 */
export function normalizeTursoPipelineUrl(rawUrl) {
  const cleaned = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!cleaned) {
    throw new Error("Turso database URL must not be empty.");
  }

  const schemeMatch = cleaned.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/);
  const mappedProtocol = schemeMatch
    ? SCHEME_MAP[`${schemeMatch[1].toLowerCase()}:`]
    : null;

  if (!mappedProtocol || !schemeMatch[2].startsWith("//")) {
    throw new Error(
      `Unsupported Turso database URL '${rawUrl}'. Expected libsql://, https://, or http:// with a valid host.`
    );
  }

  let parsed;
  try {
    parsed = new URL(`${mappedProtocol}${schemeMatch[2]}`);
  } catch {
    throw new Error(
      `Unsupported Turso database URL '${rawUrl}'. Expected libsql://, https://, or http:// with a valid host.`
    );
  }

  if (!parsed.hostname) {
    throw new Error(
      `Unsupported Turso database URL '${rawUrl}'. Expected libsql://, https://, or http:// with a valid host.`
    );
  }

  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = trimmedPath.endsWith("/v2/pipeline")
    ? trimmedPath
    : `${trimmedPath}/v2/pipeline`;
  parsed.search = "";
  parsed.hash = "";

  return parsed.toString();
}

/**
 * Encode a JS primitive into a Turso Hrana v2 JSON parameter object.
 */
export function encodeHranaArg(value) {
  if (value === null || value === undefined) {
    return { type: "null" };
  }
  if (typeof value === "boolean") {
    return { type: "integer", value: value ? "1" : "0" };
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return { type: "null" };
    }
    if (Number.isInteger(value)) {
      return { type: "integer", value: String(value) };
    }
    return { type: "float", value };
  }
  if (typeof value === "string") {
    return { type: "text", value };
  }
  throw new TypeError(`Unsupported SQL parameter type for Turso: ${typeof value}`);
}

/**
 * Decode a single Hrana v2 result cell into a plain JS value.
 */
export function decodeHranaValue(cell) {
  if (!cell || cell.type === "null") {
    return null;
  }
  if (cell.type === "integer" || cell.type === "float") {
    const num = Number(cell.value);
    return Number.isFinite(num) ? num : null;
  }
  if (cell.type === "text") {
    return String(cell.value);
  }
  if (cell.type === "blob") {
    return cell.base64 ?? null;
  }
  return cell.value ?? null;
}

export function decodeHranaRows(result) {
  const cols = Array.isArray(result?.cols) ? result.cols : [];
  const rows = Array.isArray(result?.rows) ? result.rows : [];

  return rows.map((row) => {
    const record = {};
    for (let i = 0; i < cols.length; i += 1) {
      const colName = cols[i]?.name;
      if (colName) {
        record[colName] = decodeHranaValue(row[i]);
      }
    }
    return record;
  });
}

/**
 * Execute one or more SQL statements against Turso's Hrana v2 HTTP pipeline API.
 */
export async function executeTursoPipeline(
  config,
  statements,
  { fetchImpl = fetch } = {}
) {
  if (!Array.isArray(statements) || statements.length === 0) {
    return [];
  }

  const pipelineUrl = normalizeTursoPipelineUrl(config.databaseUrl);
  const authToken = config.authToken?.trim() || null;

  const headers = {
    "Content-Type": "application/json",
  };
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }

  const requests = statements.map(({ sql, args = [] }) => ({
    type: "execute",
    stmt: {
      sql,
      args: args.map((arg) => encodeHranaArg(arg)),
    },
  }));
  requests.push({ type: "close" });

  const response = await fetchImpl(pipelineUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({ requests }),
  });

  if (!response.ok) {
    const bodyText = (await response.text()).trim().slice(0, ERROR_PREVIEW_LIMIT);
    const hint =
      (response.status === 401 || response.status === 403) && !authToken
        ? " (check that TURSO_AUTH_TOKEN is set)"
        : "";
    throw new Error(`Turso HTTP ${response.status}${hint}: ${bodyText}`);
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error("Turso returned a non-JSON response.");
  }

  const results = payload?.results;
  if (!Array.isArray(results) || results.length === 0) {
    throw new Error("Turso response is missing 'results'.");
  }

  const executeResults = [];
  for (let i = 0; i < statements.length; i += 1) {
    const entry = results[i];
    if (entry?.type === "error") {
      const err = entry.error || {};
      const detail = err.code
        ? `[${err.code}] ${err.message || "Unknown SQL error"}`
        : err.message || "Unknown SQL error";
      throw new Error(`Turso SQL execution error: ${detail}`);
    }

    const executeResult = entry?.response?.result;
    if (!executeResult) {
      throw new Error("Turso response is missing query execution result.");
    }
    executeResults.push(executeResult);
  }

  return executeResults;
}

/**
 * Query Turso for all earthquakes recorded within the configured lookback window.
 */
export async function fetchRecentEarthquakes(
  config,
  { nowMs = Date.now(), lookbackHours = 24, fetchImpl = fetch } = {}
) {
  if (!Number.isFinite(lookbackHours) || lookbackHours <= 0) {
    throw new Error("lookbackHours must be a positive number.");
  }

  const cutoffMs = Math.floor(nowMs - lookbackHours * MS_PER_HOUR);
  const [executeResult] = await executeTursoPipeline(
    config,
    [{ sql: RECENT_EARTHQUAKES_SQL, args: [cutoffMs] }],
    { fetchImpl }
  );

  return {
    earthquakes: decodeHranaRows(executeResult),
    cutoffMs,
    nowMs,
  };
}
