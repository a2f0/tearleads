import { Database } from "bun:sqlite";
import { fileURLToPath } from "node:url";
import { createEngineWasmHost } from "@tearleads/core/engine-wasm";
import {
  createBunSqliteAdapter,
  createMemoryEngineBlobStore,
  readEngineWasm,
} from "@tearleads/test-utils";
import {
  type DeviceBacking,
  type DeviceSql,
  DeviceStorageClosedError,
  type DeviceStorageIdentity,
} from "./engineDeviceTypes";

const ENGINE_WASM_PATH = fileURLToPath(
  import.meta.resolve("@tearleads/core/pkg/engine/tearleads_engine_wasm.wasm"),
);

let cachedWasmModule: WebAssembly.Module | null = null;

async function loadEngineWasmModule(): Promise<WebAssembly.Module> {
  if (!cachedWasmModule) {
    cachedWasmModule = new WebAssembly.Module(readEngineWasm(ENGINE_WASM_PATH));
  }
  return cachedWasmModule;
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
    persistent: true,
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
