const BASE_SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};

const DEFAULT_MAX_BODY_BYTES = 16 * 1024;

export class AppError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function buildCorsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) {
    return {};
  }

  const rawAllowed = String(env?.ALLOWED_ORIGINS ?? "").trim();
  if (!rawAllowed) {
    return {};
  }

  const allowedOrigins = rawAllowed
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (allowedOrigins.includes("*")) {
    return {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Max-Age": "86400",
    };
  }

  if (!allowedOrigins.includes(origin)) {
    return {};
  }

  return {
    "Access-Control-Allow-Origin": origin,
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
  };
}

export function jsonResponse(
  data,
  { status = 200, requestId, corsHeaders = {}, extraHeaders = {} } = {}
) {
  const headers = new Headers({
    ...BASE_SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    ...corsHeaders,
    ...extraHeaders,
  });

  if (requestId) {
    headers.set("X-Request-Id", requestId);
  }

  return new Response(JSON.stringify(data), { status, headers });
}

export function errorResponse(
  error,
  { requestId, corsHeaders = {}, extraHeaders = {} } = {}
) {
  const isAppError = error instanceof AppError;
  const status = isAppError ? error.status : 500;
  const code = isAppError ? error.code : "INTERNAL_ERROR";
  const message = isAppError ? error.message : "An unexpected error occurred.";

  const payload = {
    error: {
      code,
      message,
      ...(requestId ? { request_id: requestId } : {}),
      ...(isAppError && error.details !== undefined
        ? { details: error.details }
        : {}),
    },
  };

  return jsonResponse(payload, { status, requestId, corsHeaders, extraHeaders });
}

export async function readJsonBody(
  request,
  { maxBytes = DEFAULT_MAX_BODY_BYTES } = {}
) {
  const contentType = request.headers.get("Content-Type") || "";
  if (!/^application\/json\b/i.test(contentType.trim())) {
    throw new AppError(
      415,
      "UNSUPPORTED_MEDIA_TYPE",
      "Content-Type must be application/json."
    );
  }

  const declaredLength = request.headers.get("Content-Length");
  if (declaredLength !== null) {
    const parsedLength = Number(declaredLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      throw new AppError(
        413,
        "PAYLOAD_TOO_LARGE",
        `Request body exceeds maximum size of ${maxBytes} bytes.`
      );
    }
  }

  const rawText = await readBodyTextWithLimit(request, maxBytes);
  if (!rawText.trim()) {
    throw new AppError(400, "INVALID_JSON", "Request body must not be empty.");
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new AppError(400, "INVALID_JSON", "Request body is not valid JSON.");
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AppError(
      400,
      "INVALID_PAYLOAD",
      "Request body must be a JSON object."
    );
  }

  return parsed;
}

async function readBodyTextWithLimit(request, maxBytes) {
  if (!request.body) {
    return "";
  }

  const reader = request.body.getReader();
  const chunks = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new AppError(
          413,
          "PAYLOAD_TOO_LARGE",
          `Request body exceeds maximum size of ${maxBytes} bytes.`
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(combined);
}

export function decodePathSegment(rawSegment, label = "identifier") {
  try {
    const decoded = decodeURIComponent(rawSegment);
    if (!decoded) {
      throw new AppError(400, "INVALID_PATH_PARAM", `Missing ${label}.`);
    }
    return decoded;
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    throw new AppError(
      400,
      "INVALID_PATH_PARAM",
      `Malformed URL encoding for ${label}.`
    );
  }
}

export function logEvent(level, fields) {
  const line = JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    ...fields,
  });

  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}
