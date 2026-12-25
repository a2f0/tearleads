import { Database } from "bun:sqlite";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  createDirectEngineTransport,
  createEngineClient,
  type EngineClient,
} from "@tearleads/client-sdk";
import {
  createEngineWasmHost,
  type EngineWasmBlobStore,
  type EngineWasmSqliteDatabase,
} from "@tearleads/core/engine-wasm";
import { assertEngineWasmFresh } from "@tearleads/test-utils";
import type { TestSyncNetwork } from "./testSyncNetwork";

/**
 * The opt-in WASM engine host for the few tests that need what the native
 * library cannot give them: SQL beside a live engine (the native library
 * allows one connection to a vault file in a process and has no SQL command),
 * or a clock the test moves (the native engine reads the system clock; this
 * one reads `Date.now()` or a `nowMs` the test passes). The web suite's
 * fixture builder uses it too, since the browser runs this engine. Every
 * other test opens the native engine through `inMemoryEngineClientFactory.ts`,
 * `engineIntegrationHarness.ts` or `persistedPaneStorage.ts`.
 */

// Resolved through `@tearleads/core`'s declared package export; `packages/app`
// depends on `@tearleads/core` so `app#test` (`$TURBO_EXTENDS$` -> `^build`)
// runs `@tearleads/core#build`, whose hash covers the crates this is built from.
const ENGINE_WASM_PATH = fileURLToPath(
  import.meta.resolve("@tearleads/core/pkg/engine/tearleads_engine_wasm.wasm"),
);

// Only tests that explicitly opt into `allowLocalSeeding: true` on the WASM
// host load the `dev-services` build; every other test runs the app's engine.
const DEV_ENGINE_WASM_PATH = fileURLToPath(
  new URL(
    "../../../core/pkg/engine-dev/tearleads_engine_wasm.wasm",
    import.meta.url,
  ),
);

const cachedWasmModules = new Map<string, WebAssembly.Module>();

export async function loadEngineWasmModule(options?: {
  readonly devServices?: boolean | undefined;
}): Promise<WebAssembly.Module> {
  const path = options?.devServices ? DEV_ENGINE_WASM_PATH : ENGINE_WASM_PATH;
  const cached = cachedWasmModules.get(path);
  if (cached) return cached;
  assertEngineWasmFresh(path);
  const bytes = new Uint8Array(await readFile(path));
  const module = new WebAssembly.Module(bytes);
  cachedWasmModules.set(path, module);
  return module;
}

export type WasmSqliteBinding = string | number | bigint | Uint8Array | null;

export function createBunSqliteAdapter(db: Database): EngineWasmSqliteDatabase {
  const counts = { last: 0, total: 0 };
  return {
    changes: (total) => (total ? counts.total : counts.last),
    exec(sql, options) {
      const statement = db.query(sql);
      const bindings = (options?.bind ??
        []) as ReadonlyArray<WasmSqliteBinding>;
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
        outputRows.push(tuple as unknown[]);
      }
    },
  };
}

export function createMemoryEngineBlobStore(
  blobs: Map<string, Uint8Array> = new Map(),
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

/**
 * Opens an `EngineClient` on the WASM engine over a `bun:sqlite` database the
 * test can also query. Pass `database` to keep the handle; the client closes
 * it.
 */
export async function createWasmTestEngineClient(options?: {
  readonly allowLocalSeeding?: boolean | undefined;
  readonly database?: Database | undefined;
  readonly migrate?: boolean | undefined;
  readonly runtimePeerSeed?: string | undefined;
  readonly syncNetwork?: TestSyncNetwork | undefined;
}): Promise<EngineClient> {
  const allowLocalSeeding = options?.allowLocalSeeding === true;
  const wasmModule = await loadEngineWasmModule({
    devServices: allowLocalSeeding,
  });
  const db = options?.database ?? new Database(":memory:");
  const host = createEngineWasmHost({
    ...(allowLocalSeeding ? { allowLocalSeeding: true } : {}),
    blobEncryption: {
      key: new Uint8Array(32).fill(0x5a),
      namespace: "wave7b-wasm-test",
    },
    blobs: createMemoryEngineBlobStore(),
    database: createBunSqliteAdapter(db),
    runtimePeerSeed: options?.runtimePeerSeed ?? "wave7b-test-peer",
    wasmModule,
  });
  if (options?.migrate !== false) {
    try {
      host.migrateSchema();
    } catch (error) {
      host.dispose();
      db.close();
      throw error;
    }
  }
  const transport = createDirectEngineTransport(host, {
    ...(allowLocalSeeding ? { allowLocalSeeding: true } : {}),
    ...(options?.syncNetwork ? { syncNetwork: options.syncNetwork } : {}),
    closeHostOnClose: true,
  });
  return createEngineClient({
    ...transport,
    async close() {
      try {
        await transport.close?.();
      } finally {
        db.close();
      }
    },
  });
}
