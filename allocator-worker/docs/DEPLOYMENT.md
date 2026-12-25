# Gazelle RTDB Allocator — Deployment & Operations Guide

## Architecture Summary

- **Worker:** `allocator-worker/` (`gazelle-rtdb-allocator`), isolated from the private `worker/` (`gazelle-cron`) dispatcher.
- **Database:** Cloudflare D1 (`DB` binding), single source of truth for `firebase_projects` and `user_assignments`.
- **Credentials:** Per-project Cloudflare Worker secrets (`FIREBASE_SA_<PROJECT_ID_UPPER_SNAKE>`). `GoogleService-Info.plist` files supply public client configuration only — never administrative credentials.
- **Concurrency:** Atomic `db.batch()` execution with `INSERT OR IGNORE ... SELECT`, `PRIMARY KEY`, `FOREIGN KEY ... ON DELETE RESTRICT`, `CHECK (assigned_count >= 0 AND assigned_count <= max_capacity)`, and SQLite triggers maintaining `assigned_count`.

## Operational Constraints & Trade-offs

1. **Cloudflare Secret Limits:** Individual Worker secrets are capped at **5 KB** (a Firebase service account JSON is ~2.3 KB), and Workers allow **64** secrets on Free / **128** on Paid. Plan on migrating to envelope-encrypted credentials in D1 if you grow past ~60 (Free) / ~120 (Paid) projects.
2. **Revocation vs. Cost:** ID tokens are verified locally via Google's public JWKS (`RS256`). This eliminates external Auth API calls and latency, but a recently disabled/revoked user's ID token remains accepted until it expires (up to 1 hour).
3. **Shared Data Replication:** `scripts/firebase-sync/sync-firebase.mjs` calls `GET /v1/sync/targets?include_tokens=true` (protected by `SYNC_API_KEY`). The allocator Worker exchanges each shard's `FIREBASE_SA_*` secret internally for a cached, short-lived 1-hour RTDB OAuth2 `access_token` so no private keys ever leave Cloudflare and no extra GCP IAM grants are needed when adding shards. (On Workers Free, the 50-subrequest limit caps uncached token exchanges at ~45 shards per request.) To use a single external sync-only service account instead, set `ALLOCATOR_SYNC_INCLUDE_TOKENS=false` and grant `roles/firebasedatabase.admin` on every shard.
4. **Target Firebase Project Setup:** Every shard Firebase project must have **Firebase Authentication** enabled (Identity Toolkit active) and a **Realtime Database** created with security rules requiring `auth != null`.

---

## 1. Create the D1 Database

From `allocator-worker/`:

```bash
cd allocator-worker
npx wrangler d1 create gazelle-rtdb-allocator
```

Copy the returned `database_id` into [wrangler.jsonc](file:///Volumes/ATA%20LEXAR%20256GB%20-%20Data/Projects/Studies/gazelle/allocator-worker/wrangler.jsonc) under `d1_databases[0].database_id`, and confirm `CENTRAL_FIREBASE_PROJECT_ID` matches your central Firebase Auth project.

## 2. Apply Database Migrations

Local (for `wrangler dev`):
```bash
npm run db:migrate:local
```

Remote (production D1):
```bash
npm run db:migrate:remote
```

## 3. Configure Secrets

Generate and store the admin API key (protects all `/v1/admin/*` routes):

```bash
openssl rand -hex 32 | npx wrangler secret put ADMIN_API_KEY
```

For each shard Firebase project, upload its **Firebase Admin SDK service account JSON** (NOT `GoogleService-Info.plist`) as a Worker secret named `FIREBASE_SA_<PROJECT_ID_UPPER_SNAKE>`:

Example for `project_id = "gazelle-shard-1"`:
```bash
npx wrangler secret put FIREBASE_SA_GAZELLE_SHARD_1 < /path/to/gazelle-shard-1-firebase-adminsdk.json
```

> Keep all `*-firebase-adminsdk-*.json` files out of git (already covered by `.gitignore`). The Worker validates that `client_email`, `private_key`, and (when present) `project_id` match the registered project before ever assigning new users to it.

## 4. Deploy the Worker

```bash
npm run deploy
```

Smoke-test health:
```bash
curl https://<worker-url>/health
```

## 5. Extract & Register `GoogleService-Info.plist` Files

Put all project plists in a directory (filenames do not matter — `PROJECT_ID` is extracted from each file and duplicates are detected automatically).

If any plist omits `DATABASE_URL` (common for projects downloaded before RTDB creation, or regional databases like `asia-southeast1`), create a JSON map:
```json
{
  "gazelle-shard-1": "https://gazelle-shard-1-default-rtdb.asia-southeast1.firebasedatabase.app",
  "gazelle-shard-2": "https://gazelle-shard-2-default-rtdb.asia-southeast1.firebasedatabase.app"
}
```

Preview without sending (`--dry-run`):
```bash
node scripts/plist-register/register-plists.mjs \
  --dir /path/to/plists \
  --database-urls /path/to/database-urls.json \
  --default-capacity 100 \
  --dry-run
```

Register against the deployed Worker (admin key via env var, never argv):
```bash
export ALLOCATOR_ADMIN_API_KEY="<same key stored in ADMIN_API_KEY>"
node scripts/plist-register/register-plists.mjs \
  --dir /path/to/plists \
  --database-urls /path/to/database-urls.json \
  --endpoint https://<worker-url>/v1/admin/projects/register
```

On macOS, both XML and binary (`bplist00`) plist files are supported (binary conversion uses `plutil`). On Linux/CI, provide XML plist files.

## 6. Local Development & Verification

Copy `.dev.vars.example` to `.dev.vars`, populate `ADMIN_API_KEY` and test service account JSONs, then run:

```bash
npm run dev
```

Run the automated test suites from the repo root:
```bash
node --test allocator-worker/test/*.test.js scripts/plist-register/test/*.test.js
```

## 7. Instance Lifecycle Operations

- **Check pool status & missing secrets:** `GET /v1/admin/projects` (inspect `credentials_configured` and `available_capacity`).
- **Drain a shard (stop new users, keep existing sticky):** `POST /v1/admin/projects/<project_id>/disable`.
- **Re-enable a shard:** `POST /v1/admin/projects/<project_id>/enable`.
- **Adjust capacity:** `PATCH /v1/admin/projects/<project_id>` with `{ "max_capacity": 200 }` (cannot go below current `assigned_count`).
- **Record health check:** `POST /v1/admin/projects/<project_id>/health` with `{ "health_status": "unhealthy", "project_status": "unhealthy" }`.
- **Remove an empty shard:** `DELETE /v1/admin/projects/<project_id>` (blocked with `409` while users remain assigned).
