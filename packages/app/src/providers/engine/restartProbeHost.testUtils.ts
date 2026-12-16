import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createEngineWasmHost,
  type EngineWasmSqliteDatabase,
  type EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import { generateSigningSeedAndKeyPair } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";

export const RESTART_PROBE_CONTAINER_ID =
  "55555555-5555-4555-8555-555555555555";
const ENGINE_WASM_PATH = resolve(
  import.meta.dir,
  "../../../../core/pkg/engine/tearleads_engine_wasm.wasm",
);

function toSqliteBinding(
  value: unknown,
): string | number | bigint | Uint8Array | null {
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    value instanceof Uint8Array
  ) {
    return value ?? null;
  }
  throw new TypeError(
    `Unsupported SQLite binding value of type ${typeof value}`,
  );
}

function createBunSqliteAdapter(db: Database): EngineWasmSqliteDatabase {
  let lastChanges = 0;
  let totalChanges = 0;
  return {
    exec(sql, options) {
      const stmt = db.query(sql);
      const rawBindings = (options?.bind ?? []).map(toSqliteBinding);
      if (stmt.columnNames.length > 0) {
        if (options?.columnNames) {
          options.columnNames.push(...stmt.columnNames);
        }
        const rows = stmt.values(...rawBindings);
        if (options?.resultRows) {
          for (const row of rows) {
            options.resultRows.push(Array.from(row));
          }
        }
        lastChanges = 0;
      } else {
        const res = stmt.run(...rawBindings);
        lastChanges = Number(res.changes);
        totalChanges += lastChanges;
      }
    },
    changes(total) {
      return total ? totalChanges : lastChanges;
    },
  };
}

export function openRestartProbeEngineHost(nowMs: () => number): {
  readonly db: Database;
  readonly host: ReturnType<typeof createEngineWasmHost>;
} {
  const db = new Database(":memory:");
  const host = createEngineWasmHost({
    blobs: {
      deleteBlob: () => undefined,
      readBlob: () => null,
      writeBlob: () => undefined,
    },
    database: createBunSqliteAdapter(db),
    nowMs,
    wasmModule: new Uint8Array(readFileSync(ENGINE_WASM_PATH)),
  });
  host.migrateSchema();
  host.upsertContainer({
    displayName: "Root",
    effectiveAccessLevel: "admin",
    id: RESTART_PROBE_CONTAINER_ID,
    organizationId: "org-1",
  });
  return { db, host };
}

export function initRestartProbeSession(
  host: ReturnType<typeof createEngineWasmHost>,
  nowMs: number,
  wsTicket = "ws-ticket-1",
): EngineWasmSyncStatus {
  host.syncInit({
    apiOrigin: "https://api.example.test",
    deviceId: "dev-1",
    userId: "user-1",
  });
  const signing = generateSigningSeedAndKeyPair();
  const credsStatus = host.syncInstallCredentials({
    author: {
      organizationId: "org-1",
      signerDeviceId: "dev-1",
      signerPublicKeyBase64: bytesToBase64(signing.signingPublicKey),
      signerSecretKeyBase64: bytesToBase64(signing.signingPrivateKey),
      signerUserId: "user-1",
    },
  });
  host.syncSetSession({
    issuedAtMs: nowMs,
    loginWsTicket: { issuedAtMs: nowMs, ticket: wsTicket },
    token: "tok-1",
    userId: "user-1",
  });
  return credsStatus;
}
