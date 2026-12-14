import { Database } from "bun:sqlite";
import {
  createDirectEngineTransport,
  createEngineClient,
  type EngineClient,
} from "@tearleads/client-sdk";
import { createSQLiteRuntime } from "@tearleads/client-sdk/sqlite";
import { createEngineWasmHost } from "@tearleads/core/engine-wasm";
import type { WorkerRequest } from "@tearleads/sqlite-worker/types";
import type {
  CreateEngineClientOptions,
  DeleteEngineDatabaseOptions,
} from "../../src/host/AppHostConfig";
import {
  closeDatabaseBestEffort,
  createBunSqliteAdapter,
  createMemoryEngineBlobStore,
  loadEngineWasmModule,
  rewriteTestSyncWebSocketUrl,
  trackOpenTestDatabase,
} from "./inMemoryEngineClientFactory";
import { MockWorker } from "./mockWorker";
import { wsUrl } from "./msw/server";

type SqliteBinding = string | number | bigint | Uint8Array | null;

interface PersistedEngineVault {
  readonly blobs: Map<string, Uint8Array>;
  db: Database | null;
  serializedBytes: Uint8Array | null;
}

/** Real SQLite files survive worker / engine replacement, without retaining handles. */
export function createPersistedPaneStorage() {
  const paths = new Map<string, string>();
  const workers: MockWorker[] = [];
  const initializedDatabaseNames: string[] = [];
  const closedWorkers = new Set<MockWorker>();

  const engineVaults = new Map<string, PersistedEngineVault>();
  const engineClients: EngineClient[] = [];
  const initializedEngineDatabaseNames: string[] = [];
  const closedEngineClients = new Set<EngineClient>();
  let lastEngineDbName: string | null = null;

  class RestartWorker extends MockWorker {
    constructor(url?: string | URL, options?: WorkerOptions) {
      super(url, options, paths);
      workers.push(this);
    }
    protected override onRequest(message: WorkerRequest) {
      if (message.method === "init") {
        initializedDatabaseNames.push(message.params.dbName);
      }
      if (message.method === "close") closedWorkers.add(this);
    }
  }

  const createRuntime = () =>
    createSQLiteRuntime({ workerConstructor: RestartWorker });

  const createPersistedEngineClient = async (
    openOptions: CreateEngineClientOptions,
  ): Promise<EngineClient> => {
    const wasmModule = await loadEngineWasmModule();
    let vault = engineVaults.get(openOptions.dbName);
    if (!vault) {
      vault = { blobs: new Map(), db: null, serializedBytes: null };
      engineVaults.set(openOptions.dbName, vault);
    }
    if (!vault.db) {
      const db = vault.serializedBytes
        ? Database.deserialize(vault.serializedBytes)
        : new Database(":memory:");
      trackOpenTestDatabase(db);
      vault.db = db;
    }
    const openedDb = vault.db;
    initializedEngineDatabaseNames.push(openOptions.dbName);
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
      deleteDatabase: () => {
        const current = engineVaults.get(openOptions.dbName);
        if (!current) return;
        engineVaults.delete(openOptions.dbName);
        current.blobs.clear();
        current.serializedBytes = null;
        if (current.db) {
          closeDatabaseBestEffort(current.db);
          current.db = null;
        }
      },
      syncNetwork: {
        createWebSocket: (url) =>
          new globalThis.WebSocket(rewriteTestSyncWebSocketUrl(url, wsUrl)),
        fetchImpl: (input, init) => globalThis.fetch(input, init),
      },
    });
    const client = createEngineClient(transport);
    engineClients.push(client);
    const originalClose = client.close.bind(client);
    const wrappedClose = async () => {
      try {
        await originalClose();
      } finally {
        closedEngineClients.add(client);
        const current = engineVaults.get(openOptions.dbName);
        if (current && current.db === openedDb) {
          try {
            current.serializedBytes = openedDb.serialize();
          } catch {
            // Database may already be deleted.
          }
          closeDatabaseBestEffort(openedDb);
          current.db = null;
        }
      }
    };
    return Object.assign(Object.create(Object.getPrototypeOf(client)), client, {
      close: wrappedClose,
    }) as EngineClient;
  };

  const deleteEngineDatabase = async (
    deleteOptions: DeleteEngineDatabaseOptions,
  ): Promise<void> => {
    const current = engineVaults.get(deleteOptions.dbName);
    if (!current) return;
    engineVaults.delete(deleteOptions.dbName);
    current.blobs.clear();
    current.serializedBytes = null;
    if (current.db) {
      closeDatabaseBestEffort(current.db);
      current.db = null;
    }
  };

  const execEngineSql = (
    sql: string,
    bindings: ReadonlyArray<SqliteBinding> = [],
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
    closedEngineClients,
    closedWorkers,
    createEngineClient: createPersistedEngineClient,
    createRuntime,
    deleteEngineDatabase,
    engineClients,
    execEngineSql,
    hostOverrides: () => ({
      createEngineClient: createPersistedEngineClient,
      createSQLiteRuntime: createRuntime,
      deleteEngineDatabase,
    }),
    initializedDatabaseNames,
    initializedEngineDatabaseNames,
    workers,
  };
}
