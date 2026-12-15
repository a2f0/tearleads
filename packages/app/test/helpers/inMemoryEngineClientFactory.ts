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
import type {
  CreateEngineClientOptions,
  DeleteEngineDatabaseOptions,
} from "../../src/host/AppHostConfig";

// Resolved through `@tearleads/core`'s declared package export; `packages/app`
// depends on `@tearleads/core` so `app#test` (`$TURBO_EXTENDS$` -> `^build`)
// runs `@tearleads/core#build` and hashes its `pkg/**` WASM output.
const ENGINE_WASM_PATH = fileURLToPath(
  import.meta.resolve("@tearleads/core/pkg/engine/tearleads_engine_wasm.wasm"),
);

let cachedWasmModule: WebAssembly.Module | null = null;

export async function loadEngineWasmModule(): Promise<WebAssembly.Module> {
  if (!cachedWasmModule) {
    const bytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
    cachedWasmModule = new WebAssembly.Module(bytes);
  }
  return cachedWasmModule;
}

type SqliteBinding = string | number | bigint | Uint8Array | null;

export function createBunSqliteAdapter(db: Database): EngineWasmSqliteDatabase {
  const counts = { last: 0, total: 0 };
  return {
    changes: (total) => (total ? counts.total : counts.last),
    exec(sql, options) {
      const statement = db.query(sql);
      const bindings = (options?.bind ?? []) as ReadonlyArray<SqliteBinding>;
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

interface InMemoryEngineVault {
  readonly blobs: Map<string, Uint8Array>;
  readonly db: Database;
}

const namespaceVaultsByName = new Map<
  string,
  Map<string, InMemoryEngineVault>
>();
const activeVaultMaps = new Set<Map<string, InMemoryEngineVault>>();
const allOpenTestDatabases = new Set<Database>();

export function closeDatabaseBestEffort(db: Database): void {
  allOpenTestDatabases.delete(db);
  try {
    db.close();
  } catch {
    // Already closed during vault purge.
  }
}

export function trackOpenTestDatabase(db: Database): void {
  allOpenTestDatabases.add(db);
}

export function clearInMemoryTestEngineVaults(): void {
  for (const vaults of activeVaultMaps) {
    for (const vault of vaults.values()) {
      closeDatabaseBestEffort(vault.db);
      vault.blobs.clear();
    }
    vaults.clear();
  }
  activeVaultMaps.clear();
  namespaceVaultsByName.clear();
  for (const db of Array.from(allOpenTestDatabases)) {
    closeDatabaseBestEffort(db);
  }
}

function getVaultMap(namespace: string | undefined) {
  if (!namespace) {
    return new Map<string, InMemoryEngineVault>();
  }
  let existing = namespaceVaultsByName.get(namespace);
  if (!existing) {
    existing = new Map();
    namespaceVaultsByName.set(namespace, existing);
  }
  return existing;
}

function deleteVaultEntry(
  vaults: Map<string, InMemoryEngineVault>,
  dbName: string,
): void {
  const existing = vaults.get(dbName);
  if (!existing) return;
  vaults.delete(dbName);
  if (vaults.size === 0) {
    activeVaultMaps.delete(vaults);
  }
  existing.blobs.clear();
  closeDatabaseBestEffort(existing.db);
}

export function rewriteTestSyncWebSocketUrl(
  rawUrl: string,
  targetWsUrl: string | undefined,
): string {
  if (!targetWsUrl) {
    return rawUrl;
  }
  try {
    const parsed = new URL(rawUrl);
    const target = new URL(targetWsUrl);
    target.search = parsed.search;
    return target.toString();
  } catch {
    return rawUrl;
  }
}

/**
 * Creates a real in-memory Rust WASM `EngineClient` + `deleteEngineDatabase`
 * host pair backed by per-`dbName` `bun:sqlite` `:memory:` databases and
 * `globalThis.fetch` / `globalThis.WebSocket` so unit/integration tests run
 * against the production `"rust-engine"` path with MSW and test spies.
 */
export function createInMemoryEngineClientFactory(options?: {
  readonly allowLocalSeeding?: boolean | undefined;
  readonly namespace?: string | undefined;
  readonly wsUrl?: string | undefined;
}): {
  readonly createEngineClient: (
    openOptions: CreateEngineClientOptions,
  ) => Promise<EngineClient>;
  readonly deleteEngineDatabase: (
    deleteOptions: DeleteEngineDatabaseOptions,
  ) => Promise<void>;
} {
  const vaults = getVaultMap(options?.namespace);

  return {
    async createEngineClient(openOptions) {
      const wasmModule = await loadEngineWasmModule();
      let vault = vaults.get(openOptions.dbName);
      if (!vault) {
        const db = new Database(":memory:");
        allOpenTestDatabases.add(db);
        vault = { blobs: new Map(), db };
        vaults.set(openOptions.dbName, vault);
        activeVaultMaps.add(vaults);
      }
      const allowLocalSeeding =
        options?.allowLocalSeeding === true ||
        openOptions.allowLocalSeeding === true;
      const host = createEngineWasmHost({
        ...(allowLocalSeeding ? { allowLocalSeeding: true } : {}),
        blobEncryption: {
          key: openOptions.blobKey ?? new Uint8Array(32).fill(0x5a),
          namespace: openOptions.scopeKey || "test-engine-scope",
        },
        blobs: createMemoryEngineBlobStore(vault.blobs),
        database: createBunSqliteAdapter(vault.db),
        runtimePeerSeed: openOptions.runtimePeerSeed ?? "test-engine-peer",
        wasmModule,
      });
      const transport = createDirectEngineTransport(host, {
        ...(allowLocalSeeding ? { allowLocalSeeding: true } : {}),
        closeHostOnClose: true,
        deleteDatabase: () => deleteVaultEntry(vaults, openOptions.dbName),
        syncNetwork: {
          createWebSocket: (url) =>
            new globalThis.WebSocket(
              rewriteTestSyncWebSocketUrl(url, options?.wsUrl),
            ),
          fetchImpl: (input, init) => globalThis.fetch(input, init),
        },
      });
      return createEngineClient(transport);
    },
    async deleteEngineDatabase(deleteOptions) {
      deleteVaultEntry(vaults, deleteOptions.dbName);
    },
  };
}

/**
 * Generates an authentic full-history Loro snapshot and version vector using
 * the Rust `tearleads-engine-wasm` CRDT runtime without JS `@tearleads/loro`.
 */
export async function buildRustLoroSnapshotForTest(input: {
  readonly documentKind: string;
  readonly fields?: Readonly<Record<string, string>> | undefined;
  readonly localId: string;
  readonly text?: string | undefined;
}): Promise<{ readonly endVersionVector: string; readonly snapshot: string }> {
  const wasmModule = await loadEngineWasmModule();
  const db = new Database(":memory:");
  const host = createEngineWasmHost({
    blobEncryption: {
      key: new Uint8Array(32).fill(0x5a),
      namespace: "test-snapshot-builder",
    },
    blobs: createMemoryEngineBlobStore(),
    database: createBunSqliteAdapter(db),
    runtimePeerSeed: `peer-${input.localId}`,
    wasmModule,
  });
  try {
    host.migrateSchema();
    host.upsertContainer({
      displayName: "Snapshot Root",
      effectiveAccessLevel: "admin",
      id: "snapshot-root",
      localCreatedAt: "2026-01-01T00:00:00.000Z",
      localUpdatedAt: "2026-01-01T00:00:00.000Z",
      organizationId: "snapshot-org",
    });
    host.saveDocument({
      containerId: "snapshot-root",
      documentKind: input.documentKind,
      ...(input.fields !== undefined ? { fields: input.fields } : {}),
      localId: input.localId,
      organizationId: "snapshot-org",
      ...(input.text !== undefined ? { text: input.text } : {}),
    });
    const row = db
      .query(
        'SELECT "update_data", "partial_end_version_vector" FROM "document_history_updates" WHERE "local_id" = ? LIMIT 1',
      )
      .get(input.localId) as {
      readonly partial_end_version_vector: string;
      readonly update_data: string;
    } | null;
    if (!row) {
      throw new Error(
        `Rust engine did not write history update for ${input.localId}`,
      );
    }
    return {
      endVersionVector: row.partial_end_version_vector,
      snapshot: row.update_data,
    };
  } finally {
    host.dispose();
    db.close();
  }
}
