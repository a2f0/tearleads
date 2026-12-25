import { Database } from "bun:sqlite";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  createEngineWasmHost,
  type EngineWasmBlobStore,
  type EngineWasmSqliteDatabase,
} from "@tearleads/core/engine-wasm";
import { assertEngineWasmFresh } from "@tearleads/test-utils";
import {
  type DeviceBacking,
  type DeviceSql,
  DeviceStorageClosedError,
  type DeviceStorageIdentity,
} from "./engineDeviceTypes";

type SqliteBinding = string | number | bigint | Uint8Array | null;

const ENGINE_WASM_PATH = fileURLToPath(
  import.meta.resolve("@tearleads/core/pkg/engine/tearleads_engine_wasm.wasm"),
);

let cachedWasmModule: WebAssembly.Module | null = null;

async function loadEngineWasmModule(): Promise<WebAssembly.Module> {
  if (!cachedWasmModule) {
    assertEngineWasmFresh(ENGINE_WASM_PATH);
    const bytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
    cachedWasmModule = new WebAssembly.Module(bytes);
  }
  return cachedWasmModule;
}

function toSqliteBindings(
  bind?: ReadonlyArray<unknown>,
): ReadonlyArray<SqliteBinding> {
  if (!bind) return [];
  return bind.map((value) => {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "bigint" ||
      value instanceof Uint8Array
    ) {
      return value;
    }
    if (typeof value === "boolean") {
      return value ? 1 : 0;
    }
    return value === undefined ? null : String(value);
  });
}

function createBunSqliteAdapter(db: Database): EngineWasmSqliteDatabase {
  const counts = { last: 0, total: 0 };
  return {
    changes: (total) => (total ? counts.total : counts.last),
    exec(sql, options) {
      const statement = db.query(sql);
      const bindings = toSqliteBindings(options?.bind);
      if (statement.columnNames.length === 0) {
        counts.last = Number(statement.run(...bindings).changes);
        counts.total += counts.last;
        return;
      }
      counts.last = 0;
      options?.columnNames?.push(...statement.columnNames);
      const outputRows = options?.resultRows;
      if (!outputRows) return;
      for (const tuple of statement.values(...bindings)) {
        if (Array.isArray(tuple)) {
          outputRows.push(tuple);
        }
      }
    },
  };
}

function createMemoryEngineBlobStore(
  blobs: Map<string, Uint8Array>,
): EngineWasmBlobStore {
  return {
    deleteBlob: (key) => {
      blobs.delete(key);
    },
    readBlob: (key) => blobs.get(key) ?? null,
    writeBlob: (key, bytes) => {
      blobs.set(key, bytes.slice());
    },
  };
}

function createBunDeviceSql(open: () => Database): DeviceSql {
  return {
    all(statement, bind = []) {
      const rows: Record<string, unknown>[] = [];
      for (const raw of open()
        .query(statement)
        .all(...bind)) {
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
          continue;
        }
        const record: Record<string, unknown> = {};
        for (const [column, value] of Object.entries(raw)) {
          record[column] = value;
        }
        rows.push(record);
      }
      return rows;
    },
    run(statement, bind = []) {
      open()
        .query(statement)
        .run(...bind);
    },
  };
}

/**
 * One install on the WASM engine host: an in-memory `bun:sqlite` database
 * and blob map the host calls back into, as the harness ran every device
 * before `tearleads-native`. A scenario file opts into it with
 * `keepWasmEngineHost`, and only for what the native host cannot do.
 */
export function createWasmDeviceBacking(
  identity: DeviceStorageIdentity,
): DeviceBacking {
  const db = new Database(":memory:");
  const blobs = new Map<string, Uint8Array>();
  let closed = false;
  const open = (): Database => {
    if (closed) {
      throw new DeviceStorageClosedError(`${identity.databaseId} is closed`);
    }
    return db;
  };
  const close = (): void => {
    closed = true;
    db.close();
  };
  return {
    close,
    destroy: close,
    engineHost: "wasm",
    async openEngineHost() {
      const wasmModule = await loadEngineWasmModule();
      return createEngineWasmHost({
        blobEncryption: {
          key: identity.blobKey,
          namespace: identity.databaseId,
        },
        blobs: createMemoryEngineBlobStore(blobs),
        database: createBunSqliteAdapter(open()),
        runtimePeerSeed: identity.runtimePeerSeed,
        wasmModule,
      });
    },
    sql: createBunDeviceSql(open),
  };
}
