import { Database } from "bun:sqlite";
import {
  createDirectEngineTransport,
  createEngineClient,
  type EngineClient,
} from "@tearleads/client-sdk";
import { createEngineWasmHost } from "@tearleads/core/engine-wasm";
import {
  type BunSqliteBinding,
  createBunSqliteAdapter,
  createMemoryEngineBlobStore,
} from "@tearleads/test-utils";
import type { CreateEngineClientOptions } from "../../src/host/AppHostConfig";
import { registerTestEngineVaultCleanup } from "./engine/testEngineVaultHooks";
import { createTestSyncNetwork } from "./engine/testSyncNetwork";
import { wsUrl } from "./msw/server";
import { trackPersistedPaneEngineClients } from "./persistedPaneStorage";
import { loadEngineWasmModule } from "./wasmTestEngine";

const openDatabases = new Set<Database>();

function closeDatabase(db: Database): void {
  openDatabases.delete(db);
  try {
    db.close();
  } catch {
    // Already closed.
  }
}

// `clearInMemoryTestEngineVaults()` and the preload close every database
// still open, so no engine outlives its test or its file.
registerTestEngineVaultCleanup(() => {
  for (const db of Array.from(openDatabases)) {
    closeDatabase(db);
  }
});

interface PersistedEngineVault {
  readonly blobs: Map<string, Uint8Array>;
  db: Database | null;
  serializedBytes: Uint8Array | null;
}

/**
 * `createPersistedPaneStorage` on the WASM engine, for a test that runs SQL
 * beside the live engine through `execEngineSql`, or that moves the clock:
 * this engine reads `Date.now()`. A vault survives engine replacement as
 * serialized `bun:sqlite` bytes, without an open handle.
 */
export function createWasmPersistedPaneStorage() {
  const engineVaults = new Map<string, PersistedEngineVault>();
  let lastEngineDbName: string | null = null;

  const deleteDatabase = (dbName: string): void => {
    const current = engineVaults.get(dbName);
    if (!current) return;
    engineVaults.delete(dbName);
    current.blobs.clear();
    current.serializedBytes = null;
    if (current.db) {
      closeDatabase(current.db);
      current.db = null;
    }
  };

  const open = async (
    openOptions: CreateEngineClientOptions,
  ): Promise<EngineClient> => {
    const wasmModule = await loadEngineWasmModule({
      devServices: openOptions.allowLocalSeeding === true,
    });
    let vault = engineVaults.get(openOptions.dbName);
    if (!vault) {
      vault = { blobs: new Map(), db: null, serializedBytes: null };
      engineVaults.set(openOptions.dbName, vault);
    }
    if (!vault.db) {
      const db = vault.serializedBytes
        ? Database.deserialize(vault.serializedBytes)
        : new Database(":memory:");
      openDatabases.add(db);
      vault.db = db;
    }
    const openedDb = vault.db;
    lastEngineDbName = openOptions.dbName;

    const host = createEngineWasmHost({
      ...(openOptions.allowLocalSeeding ? { allowLocalSeeding: true } : {}),
      blobEncryption: {
        key: openOptions.blobKey ?? new Uint8Array(32).fill(0x5a),
        namespace: openOptions.scopeKey || "test-engine-scope",
      },
      blobs: createMemoryEngineBlobStore(vault.blobs),
      database: createBunSqliteAdapter(openedDb),
      runtimePeerSeed: openOptions.runtimePeerSeed ?? "test-engine-peer",
      wasmModule,
    });
    const transport = createDirectEngineTransport(host, {
      ...(openOptions.allowLocalSeeding ? { allowLocalSeeding: true } : {}),
      closeHostOnClose: true,
      deleteDatabase: () => deleteDatabase(openOptions.dbName),
      syncNetwork: createTestSyncNetwork(wsUrl),
    });
    return createEngineClient({
      ...transport,
      async close() {
        try {
          await transport.close?.();
        } finally {
          const current = engineVaults.get(openOptions.dbName);
          if (current && current.db === openedDb) {
            try {
              current.serializedBytes = openedDb.serialize();
            } catch {
              // Database may already be deleted.
            }
            closeDatabase(openedDb);
            current.db = null;
          }
        }
      },
    });
  };

  const execEngineSql = (
    sql: string,
    bindings: ReadonlyArray<BunSqliteBinding> = [],
    dbName = lastEngineDbName,
  ): Record<string, unknown>[] => {
    if (!dbName) {
      throw new Error("No persisted engine database has been opened yet.");
    }
    const vault = engineVaults.get(dbName);
    if (!vault?.db) {
      throw new Error(`Persisted engine database '${dbName}' is not open.`);
    }
    const statement = vault.db.query(sql);
    if (statement.columnNames.length === 0) {
      statement.run(...bindings);
      return [];
    }
    return statement.all(...bindings) as Record<string, unknown>[];
  };

  return {
    ...trackPersistedPaneEngineClients({
      createEngineClient: open,
      deleteEngineDatabase: async ({ dbName }) => deleteDatabase(dbName),
    }),
    execEngineSql,
  };
}
