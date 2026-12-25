# Gazelle RTDB Allocator API Reference

Base URL: `https://<worker-name>.<subdomain>.workers.dev` (or your custom domain).

All responses return JSON with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, and `X-Request-Id`.

## Error Envelope

```json
{
  "error": {
    "code": "ERROR_CODE",
    "message": "Human-readable description",
    "request_id": "uuid",
    "details": {}
  }
}
```

## Authentication

| Route Group | Header | Verification |
| --- | --- | --- |
| Public health | None | Unauthenticated D1 ping |
| User allocation (`/v1/allocations*`) | `Authorization: Bearer <firebase_id_token>` | RS256 verified against Google JWKS (`https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com`), `iss`, `aud`, `exp`, `iat`, `auth_time`, and `sub` validated for `CENTRAL_FIREBASE_PROJECT_ID` |
| Sync target discovery (`/v1/sync/targets`) | `Authorization: Bearer <SYNC_API_KEY>` | Constant-time SHA-256 comparison against least-privilege Worker secret `SYNC_API_KEY` (fails closed with `503` if unset); returns non-secret target URLs only |
| Admin management (`/v1/admin/*`) | `Authorization: Bearer <ADMIN_API_KEY>` | Constant-time SHA-256 comparison against Worker secret `ADMIN_API_KEY` (fails closed with `503` if unset) |

---

## Health

### `GET /health`

Runs `SELECT 1` against D1.

**Response `200`:**
```json
{ "status": "ok", "service": "gazelle-rtdb-allocator" }
```

---

## User Allocation Endpoints

### `POST /v1/allocations`

Idempotent sticky allocation endpoint. Returns the user's existing assignment if present (`200`), or atomically assigns the active, credentialed project with the lowest `assigned_count` below `max_capacity` (`201`). Always mints a fresh Firebase Custom Authentication token for the assigned project (`expires_in = 3600` seconds) using that project's separately provisioned service account secret.

Existing assignments are sticky and never automatically rebalanced, even if the assigned project is later marked `disabled` (which stops *new* allocations only).

**Response (`201` new assignment, `200` existing sticky assignment):**
```json
{
  "uid": "firebase-auth-uid",
  "project_id": "gazelle-shard-1",
  "database_url": "https://gazelle-shard-1-default-rtdb.asia-southeast1.firebasedatabase.app",
  "assigned_at": "2026-12-25T06:20:40.000Z",
  "project_status": "active",
  "firebase_config": {
    "project_id": "gazelle-shard-1",
    "database_url": "https://gazelle-shard-1-default-rtdb.asia-southeast1.firebasedatabase.app",
    "api_key": "AIzaSy...",
    "google_app_id": "1:111111111111:ios:...",
    "gcm_sender_id": "111111111111",
    "bundle_id": "com.example.gazelle",
    "storage_bucket": "gazelle-shard-1.firebasestorage.app",
    "client_id": "111111111111-....apps.googleusercontent.com"
  },
  "custom_token": "<RS256 Firebase Custom Auth JWT>",
  "custom_token_expires_in": 3600,
  "is_new_assignment": true
}
```

**Common error codes:**
- `401` — `MISSING_AUTH_TOKEN`, `INVALID_AUTH_HEADER`, `INVALID_TOKEN`, `INVALID_ALGORITHM`, `MISSING_KEY_ID`, `UNKNOWN_KEY_ID`, `INVALID_SIGNATURE`, `INVALID_ISSUER`, `INVALID_AUDIENCE`, `TOKEN_EXPIRED`, `TOKEN_NOT_YET_VALID`
- `503` — `NO_CAPACITY_AVAILABLE`, `PROJECT_CREDENTIALS_UNAVAILABLE`, `JWKS_UNAVAILABLE`, `CENTRAL_AUTH_NOT_CONFIGURED`

### `GET /v1/allocations/me`

Read-only lookup for the authenticated user's current assignment (does not allocate and does not mint a custom token). Returns `200` with assignment metadata + `firebase_config`, or `404 ASSIGNMENT_NOT_FOUND`.

---

## Sync Discovery Endpoint

Requires `Authorization: Bearer <SYNC_API_KEY>` (separate from `ADMIN_API_KEY`). Never exposes secrets or private keys.

### `GET /v1/sync/targets`

Returns RTDB instances that should receive synced data. By default includes every project where `status = 'active' OR assigned_count > 0`, so `disabled` or `maintenance` shards with sticky users continue receiving fresh data.

Query parameters:
- `include_all=true` — include empty non-active projects.
- `include_tokens=true` — exchange each project's `FIREBASE_SA_*` Worker secret internally with Google OAuth2 (`firebase.database` + `userinfo.email` scopes) and return a short-lived 1-hour `access_token` (cached in isolate memory; private keys are never exposed). Token failures are isolated per target via `token_error`.

**Response `200` (with `?include_tokens=true`):**
```json
{
  "targets": [
    {
      "project_id": "gazelle-6c0d4",
      "database_url": "https://gazelle-6c0d4-default-rtdb.asia-southeast1.firebasedatabase.app",
      "status": "active",
      "assigned_count": 2,
      "access_token": "ya29....",
      "access_token_expires_in": 3600
    },
    {
      "project_id": "gazelle2-5ad1a",
      "database_url": "https://gazelle2-5ad1a-default-rtdb.asia-southeast1.firebasedatabase.app",
      "status": "active",
      "assigned_count": 2,
      "access_token": "ya29....",
      "access_token_expires_in": 3600
    }
  ]
}
```

---

## Admin Endpoints

All require `Authorization: Bearer <ADMIN_API_KEY>`.

### `POST /v1/admin/projects/register`

Bulk idempotent upsert designed for `scripts/plist-register/register-plists.mjs`. Max body size: 256 KB; max 200 projects per request.

- Rejects duplicate `project_id` values in the same payload with `400 DUPLICATE_PROJECT_ID`.
- On insert: defaults `status = "active"`, `max_capacity = DEFAULT_MAX_CAPACITY` (100), `service_account_secret_name = "FIREBASE_SA_" + PROJECT_ID.toUpperCase().replaceAll("-", "_")`.
- On conflict (`project_id` exists): updates `database_url` and any explicitly provided fields. Never modifies `assigned_count`, and preserves existing `status`, `max_capacity`, `notes`, and omitted client fields so re-running registration is safe.

See [example-registration-payload.json](file:///Volumes/ATA%20LEXAR%20256GB%20-%20Data/Projects/Studies/gazelle/allocator-worker/docs/example-registration-payload.json).

**Response `200`:**
```json
{
  "registered": 2,
  "created": 2,
  "updated": 0,
  "projects": [
    {
      "project_id": "gazelle-shard-1",
      "database_url": "https://gazelle-shard-1-default-rtdb.asia-southeast1.firebasedatabase.app",
      "status": "active",
      "max_capacity": 100,
      "assigned_count": 0,
      "available_capacity": 100,
      "utilization_ratio": 0,
      "service_account_secret_name": "FIREBASE_SA_GAZELLE_SHARD_1",
      "credentials_configured": true,
      "firebase_config": { "project_id": "gazelle-shard-1", "database_url": "..." },
      "plist_metadata": null,
      "last_health_check_at": null,
      "last_health_status": null,
      "notes": null,
      "created_at": "...",
      "updated_at": "..."
    }
  ]
}
```

### `GET /v1/admin/projects`

Optional query param: `?status=active|disabled|maintenance|unhealthy`.

Returns `{ summary, projects }` ordered by `assigned_count ASC, created_at ASC, project_id ASC`.

### `POST /v1/admin/projects`

Strict single-project create (`201`). Returns `409 PROJECT_ALREADY_EXISTS` if `project_id` already exists.

### `GET /v1/admin/projects/:projectId`

Returns a single project record (`200`) or `404 PROJECT_NOT_FOUND`.

### `PATCH /v1/admin/projects/:projectId`

Updates any subset of:
`database_url`, `max_capacity`, `status`, `notes`, `plist_metadata`, `last_health_status`, `last_health_check_at`, `api_key`, `google_app_id`, `gcm_sender_id`, `bundle_id`, `storage_bucket`, `client_id`.

- Rejects unknown or immutable fields (`project_id`, `assigned_count`, `service_account_secret_name`) with `400 INVALID_FIELD`.
- Rejects reducing `max_capacity` below current `assigned_count` with `409 CAPACITY_BELOW_ASSIGNED_COUNT`.

### `POST /v1/admin/projects/:projectId/enable`

Sets `status` to `"active"`.

### `POST /v1/admin/projects/:projectId/disable`

Sets `status` to `"disabled"` (halts new allocations; existing assignments remain sticky).

### `POST /v1/admin/projects/:projectId/health`

Updates `last_health_status` (`healthy`, `degraded`, `unhealthy`, `unknown`) and `last_health_check_at` (current UTC time). Optionally accepts `project_status` (`active`, `disabled`, `maintenance`, `unhealthy`) to transition allocation eligibility atomically.

### `DELETE /v1/admin/projects/:projectId`

Deletes a project only when zero users are assigned (`ON DELETE RESTRICT`). Returns `409 PROJECT_HAS_ASSIGNMENTS` with `{ assigned_count }` otherwise.

### `GET /v1/admin/assignments/:uid`

Inspects a user's current sticky assignment (`200` or `404 ASSIGNMENT_NOT_FOUND`).

### `DELETE /v1/admin/assignments/:uid`

Explicitly removes a user's assignment (for account deletion or manual migration only). The SQLite `AFTER DELETE` trigger atomically decrements `assigned_count`.

---

## Mobile Application Integration Contract

Because the mobile app lives in a separate repository, follow this sequence in your client Firebase integration:

1. **Authenticate on the central Firebase Auth project** (default Firebase app) and obtain a fresh ID token (`getIdToken()`).
2. **Call `POST /v1/allocations`** with `Authorization: Bearer <central_id_token>`.
   - On first launch / login, this allocates a shard (`201`).
   - On subsequent launches / token refresh, this returns the exact same sticky shard (`200`) with a fresh `custom_token`.
3. **Cache `project_id`, `database_url`, and `firebase_config`** locally per central `uid` so the app knows which shard to target (never cache `custom_token` past its 1-hour expiry). Always re-call `POST /v1/allocations` when signing in to a cold session or when the shard Firebase Auth session needs a fresh custom token.
4. **Configure a named secondary Firebase App instance** using `project_id` as the app name (e.g. `rtdb-${project_id}`) and either:
   - the `firebase_config` fields returned by the Worker (recommended — lets you add new shards without shipping an app update), or
   - a matching bundled `GoogleService-Info.plist`.
5. **Sign in to the named secondary app's Auth instance** using `signInWithCustomToken(custom_token)`.
6. **Connect the Realtime Database client** to that named app and `database_url` explicitly.
7. **On central sign-out**, also sign out of the secondary Firebase app instance and clear the cached shard config for the previous `uid`.
8. **Handle `503`** (`NO_CAPACITY_AVAILABLE` / `PROJECT_CREDENTIALS_UNAVAILABLE`) with exponential backoff and a clear user-facing retry state. Never silently fall back to another user's shard.
