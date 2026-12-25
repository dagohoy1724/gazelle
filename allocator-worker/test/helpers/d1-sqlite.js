import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SCHEMA_PATH = path.resolve(
  __dirname,
  "../../migrations/0001_initial_schema.sql"
);

class D1PreparedStatementShim {
  constructor(database, sql, params = [], hooks = {}) {
    this.database = database;
    this.sql = sql;
    this.params = params;
    this.hooks = hooks;
  }

  bind(...params) {
    return new D1PreparedStatementShim(this.database, this.sql, params, this.hooks);
  }

  executeSync() {
    const stmt = this.database.prepare(this.sql);
    const trimmed = this.sql.trim().toUpperCase();
    const returnsRows =
      trimmed.startsWith("SELECT") ||
      trimmed.startsWith("PRAGMA") ||
      /\bRETURNING\b/.test(trimmed);

    if (returnsRows) {
      const results = stmt.all(...this.params).map((row) => ({ ...row }));
      return {
        success: true,
        results,
        meta: { changes: 0, last_row_id: 0 },
      };
    }

    const info = stmt.run(...this.params);
    return {
      success: true,
      results: [],
      meta: {
        changes: Number(info.changes ?? 0),
        last_row_id: Number(info.lastInsertRowid ?? 0),
      },
    };
  }

  async all() {
    if (this.hooks.beforeRead) {
      await this.hooks.beforeRead(this.sql);
    }
    return this.executeSync();
  }

  async first(columnName = null) {
    const result = await this.all();
    const row = result.results[0] ?? null;
    if (!row || columnName === null) {
      return row;
    }
    return row[columnName] ?? null;
  }

  async run() {
    if (this.hooks.beforeWrite) {
      await this.hooks.beforeWrite(this.sql);
    }
    return this.executeSync();
  }
}

export function createTestD1Database({ hooks = {} } = {}) {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON;");
  const schemaSql = readFileSync(SCHEMA_PATH, "utf8");
  database.exec(schemaSql);

  return {
    raw: database,
    prepare(sql) {
      return new D1PreparedStatementShim(database, sql, [], hooks);
    },
    async batch(statements) {
      if (hooks.beforeBatch) {
        await hooks.beforeBatch(statements);
      }

      database.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map((stmt) => stmt.executeSync());
        database.exec("COMMIT");
        return results;
      } catch (err) {
        database.exec("ROLLBACK");
        throw err;
      }
    },
    close() {
      database.close();
    },
  };
}

export function createRsaTestKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });

  return {
    publicKey,
    privateKey,
    publicJwk: publicKey.export({ format: "jwk" }),
    privatePem: privateKey.export({ type: "pkcs8", format: "pem" }),
    publicPem: publicKey.export({ type: "spki", format: "pem" }),
  };
}

export function makeServiceAccountJson(projectId, keyPair) {
  return JSON.stringify({
    type: "service_account",
    project_id: projectId,
    client_email: `firebase-adminsdk@${projectId}.iam.gserviceaccount.com`,
    private_key: keyPair.privatePem,
    token_uri: "https://oauth2.googleapis.com/token",
  });
}

export async function signTestJwt(header, payload, privatePem) {
  const encode = (obj) =>
    Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
  const headerSeg = encode(header);
  const payloadSeg = encode(payload);
  const signingInput = `${headerSeg}.${payloadSeg}`;

  const body = privatePem
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const der = Buffer.from(body, "base64");

  const key = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${Buffer.from(sig).toString("base64url")}`;
}

export function createJwksFetchMock(keysByKid, { cacheControl = "public, max-age=3600" } = {}) {
  let callCount = 0;
  const fetchImpl = async () => {
    callCount += 1;
    const keys = Object.entries(keysByKid).map(([kid, jwk]) => ({
      ...jwk,
      kid,
      alg: "RS256",
      use: "sig",
    }));
    return new Response(JSON.stringify({ keys }), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": cacheControl,
      },
    });
  };
  return {
    fetchImpl,
    getCallCount: () => callCount,
  };
}
