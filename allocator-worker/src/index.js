import {
  extractBearerToken,
  requireAdminAuth,
  requireSyncAuth,
  verifyFirebaseIdToken,
} from "./auth.js";
import { allocateWithCustomToken, findExistingAssignment, formatPublicAssignment } from "./allocation.js";
import {
  AppError,
  buildCorsHeaders,
  decodePathSegment,
  errorResponse,
  jsonResponse,
  logEvent,
  readJsonBody,
} from "./http.js";
import {
  createProject,
  deleteAssignmentByUid,
  deleteProject,
  getAssignmentByUid,
  getProject,
  listProjects,
  listSyncTargets,
  recordProjectHealth,
  registerProjects,
  setProjectStatus,
  updateProject,
} from "./projects.js";

const MAX_REGISTER_BODY_BYTES = 256 * 1024;
const DEFAULT_MAX_BODY_BYTES = 16 * 1024;

function requireDatabase(env) {
  if (!env?.DB) {
    throw new AppError(
      503,
      "DATABASE_NOT_CONFIGURED",
      "D1 database binding 'DB' is not configured."
    );
  }
  return env.DB;
}

async function authenticateUser(request, env, options) {
  const idToken = extractBearerToken(request);
  return verifyFirebaseIdToken(idToken, env?.CENTRAL_FIREBASE_PROJECT_ID, {
    nowMs: options.nowMs,
    fetchImpl: options.fetchImpl,
    jwksUrl: options.jwksUrl,
  });
}

function matchPath(pathname) {
  if (pathname === "/health") {
    return { route: "health", allowedMethods: ["GET"] };
  }
  if (pathname === "/v1/allocations") {
    return { route: "allocate", allowedMethods: ["POST"] };
  }
  if (pathname === "/v1/allocations/me") {
    return { route: "allocation_me", allowedMethods: ["GET"] };
  }
  if (pathname === "/v1/sync/targets") {
    return { route: "sync_targets", allowedMethods: ["GET"] };
  }
  if (pathname === "/v1/admin/projects/register") {
    return { route: "admin_register_projects", allowedMethods: ["POST"] };
  }
  if (pathname === "/v1/admin/projects") {
    return { route: "admin_projects", allowedMethods: ["GET", "POST"] };
  }

  const projectActionMatch = pathname.match(
    /^\/v1\/admin\/projects\/([^/]+)\/(enable|disable|health)$/
  );
  if (projectActionMatch) {
    return {
      route: `admin_project_${projectActionMatch[2]}`,
      allowedMethods: ["POST"],
      params: {
        projectId: decodePathSegment(projectActionMatch[1], "project_id"),
      },
    };
  }

  const projectItemMatch = pathname.match(/^\/v1\/admin\/projects\/([^/]+)$/);
  if (projectItemMatch) {
    return {
      route: "admin_project_item",
      allowedMethods: ["GET", "PATCH", "DELETE"],
      params: {
        projectId: decodePathSegment(projectItemMatch[1], "project_id"),
      },
    };
  }

  const assignmentItemMatch = pathname.match(
    /^\/v1\/admin\/assignments\/([^/]+)$/
  );
  if (assignmentItemMatch) {
    return {
      route: "admin_assignment_item",
      allowedMethods: ["GET", "DELETE"],
      params: {
        uid: decodePathSegment(assignmentItemMatch[1], "uid"),
      },
    };
  }

  return null;
}

async function routeRequest(request, env, matched, url, options, context) {
  const { method } = request;
  const { route, params } = matched;

  if (route === "health") {
    const db = requireDatabase(env);
    await db.prepare("SELECT 1 AS ok").first();
    return {
      status: 200,
      data: { status: "ok", service: "gazelle-rtdb-allocator" },
    };
  }

  if (route === "allocate") {
    const db = requireDatabase(env);
    const { uid } = await authenticateUser(request, env, options);
    context.uid = uid;
    const { isNew, payload } = await allocateWithCustomToken(db, env, uid, {
      nowMs: options.nowMs,
    });
    context.projectId = payload.project_id;
    context.isNewAssignment = isNew;
    return { status: isNew ? 201 : 200, data: payload };
  }

  if (route === "allocation_me") {
    const db = requireDatabase(env);
    const { uid } = await authenticateUser(request, env, options);
    context.uid = uid;
    const existing = await findExistingAssignment(db, uid);
    if (!existing) {
      throw new AppError(
        404,
        "ASSIGNMENT_NOT_FOUND",
        "No RTDB assignment exists for the authenticated user."
      );
    }
    context.projectId = existing.project_id;
    return { status: 200, data: formatPublicAssignment(existing) };
  }

  if (route === "sync_targets") {
    await requireSyncAuth(request, env);
    const db = requireDatabase(env);
    const includeAll =
      url.searchParams.get("include_all")?.trim().toLowerCase() === "true";
    const includeTokens =
      url.searchParams.get("include_tokens")?.trim().toLowerCase() === "true";
    const data = await listSyncTargets(db, env, {
      includeAll,
      includeTokens,
      nowMs: options.nowMs,
      fetchImpl: options.fetchImpl,
    });
    return { status: 200, data };
  }

  // All remaining routes require admin authentication.
  await requireAdminAuth(request, env);
  const db = requireDatabase(env);

  if (route === "admin_register_projects") {
    const body = await readJsonBody(request, {
      maxBytes: MAX_REGISTER_BODY_BYTES,
    });
    const data = await registerProjects(db, env, body, {
      nowMs: options.nowMs,
    });
    return { status: 200, data };
  }

  if (route === "admin_projects") {
    if (method === "GET") {
      const data = await listProjects(db, env, {
        statusFilter: url.searchParams.get("status"),
      });
      return { status: 200, data };
    }
    const body = await readJsonBody(request, {
      maxBytes: DEFAULT_MAX_BODY_BYTES,
    });
    const data = await createProject(db, env, body, { nowMs: options.nowMs });
    context.projectId = data.project_id;
    return { status: 201, data };
  }

  if (route === "admin_project_item") {
    context.projectId = params.projectId;
    if (method === "GET") {
      return { status: 200, data: await getProject(db, env, params.projectId) };
    }
    if (method === "PATCH") {
      const body = await readJsonBody(request, {
        maxBytes: DEFAULT_MAX_BODY_BYTES,
      });
      return {
        status: 200,
        data: await updateProject(db, env, params.projectId, body, {
          nowMs: options.nowMs,
        }),
      };
    }
    return { status: 200, data: await deleteProject(db, env, params.projectId) };
  }

  if (route === "admin_project_enable") {
    context.projectId = params.projectId;
    return {
      status: 200,
      data: await setProjectStatus(db, env, params.projectId, "active", {
        nowMs: options.nowMs,
      }),
    };
  }

  if (route === "admin_project_disable") {
    context.projectId = params.projectId;
    return {
      status: 200,
      data: await setProjectStatus(db, env, params.projectId, "disabled", {
        nowMs: options.nowMs,
      }),
    };
  }

  if (route === "admin_project_health") {
    context.projectId = params.projectId;
    const body = await readJsonBody(request, {
      maxBytes: DEFAULT_MAX_BODY_BYTES,
    });
    return {
      status: 200,
      data: await recordProjectHealth(db, env, params.projectId, body, {
        nowMs: options.nowMs,
      }),
    };
  }

  if (route === "admin_assignment_item") {
    context.uid = params.uid;
    if (method === "GET") {
      return { status: 200, data: await getAssignmentByUid(db, params.uid) };
    }
    return { status: 200, data: await deleteAssignmentByUid(db, params.uid) };
  }

  throw new AppError(404, "NOT_FOUND", "Endpoint not found.");
}

export function createRequestHandler(defaults = {}) {
  return async function handleRequest(request, env, overrides = {}) {
    const startMs = Date.now();
    const requestId = crypto.randomUUID();
    const url = new URL(request.url);
    const corsHeaders = buildCorsHeaders(request, env);
    const options = {
      nowMs: overrides.nowMs ?? defaults.nowMs ?? Date.now(),
      fetchImpl: overrides.fetchImpl ?? defaults.fetchImpl ?? fetch,
      jwksUrl: overrides.jwksUrl ?? defaults.jwksUrl,
      logger: overrides.logger ?? defaults.logger ?? logEvent,
    };

    const logContext = {
      request_id: requestId,
      method: request.method,
      path: url.pathname,
    };

    if (request.method === "OPTIONS") {
      const headers = new Headers({
        "Cache-Control": "no-store",
        ...corsHeaders,
        "X-Request-Id": requestId,
      });
      return new Response(null, { status: 204, headers });
    }

    try {
      const matched = matchPath(url.pathname);
      if (!matched) {
        throw new AppError(404, "NOT_FOUND", "Endpoint not found.");
      }

      if (!matched.allowedMethods.includes(request.method)) {
        const allowHeader = matched.allowedMethods.join(", ");
        const err = new AppError(
          405,
          "METHOD_NOT_ALLOWED",
          `Method ${request.method} is not allowed for ${url.pathname}.`
        );
        options.logger("warn", {
          ...logContext,
          event: "request_rejected",
          status: 405,
          error_code: err.code,
          duration_ms: Date.now() - startMs,
        });
        return errorResponse(err, {
          requestId,
          corsHeaders,
          extraHeaders: { Allow: allowHeader },
        });
      }

      const routeContext = {};
      const { status, data } = await routeRequest(
        request,
        env,
        matched,
        url,
        options,
        routeContext
      );

      options.logger("info", {
        ...logContext,
        event: matched.route,
        status,
        ...(routeContext.uid ? { uid: routeContext.uid } : {}),
        ...(routeContext.projectId
          ? { project_id: routeContext.projectId }
          : {}),
        ...(routeContext.isNewAssignment !== undefined
          ? { is_new_assignment: routeContext.isNewAssignment }
          : {}),
        duration_ms: Date.now() - startMs,
      });

      return jsonResponse(data, { status, requestId, corsHeaders });
    } catch (error) {
      const isAppError = error instanceof AppError;
      const status = isAppError ? error.status : 500;
      const errorCode = isAppError ? error.code : "INTERNAL_ERROR";

      options.logger(status >= 500 ? "error" : "warn", {
        ...logContext,
        event: "request_failed",
        status,
        error_code: errorCode,
        error_message:
          error instanceof Error ? error.message : String(error),
        duration_ms: Date.now() - startMs,
      });

      return errorResponse(error, { requestId, corsHeaders });
    }
  };
}

const handleFetch = createRequestHandler();

export default {
  fetch(request, env) {
    return handleFetch(request, env);
  },
};
