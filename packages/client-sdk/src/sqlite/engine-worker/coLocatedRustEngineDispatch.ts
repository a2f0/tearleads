import {
  createEngineWasmWorkerHost,
  type EngineWasmBlobStore,
  type EngineWasmSqliteDatabase,
  type EngineWasmWorkerHost,
} from "@tearleads/core/engine-wasm";
import {
  dispatchExtraEngineCommand,
  type ExtraEngineHost,
} from "./coLocatedRustEngineExtraDispatch";
import type {
  ClearableEngineBlobStore,
  ClosableEngineBlobStore,
  CoLocatedRustEngineRequest,
  CoLocatedRustEngineResultPayload,
  CoLocatedRustEngineWorkerState,
} from "./coLocatedRustEngineProtocol";
import {
  dispatchRustSyncCommand,
  kickActiveSyncAfterWrite,
} from "./coLocatedRustSyncDispatch";
import type { CoLocatedRustSyncEffectRunner } from "./coLocatedRustSyncRunner";
import type { CreateCoLocatedRustEngineWorkerHostOptions } from "./coLocatedRustWorkerTypes";
import { deriveLocalEngineBlobKey } from "./localEngineBlobKey";
import type {
  CoLocatedDatabaseBackend,
  CoLocatedEngineOpenOptions,
  CoLocatedSqliteDatabase,
} from "./protocol";

/**
 * Creates an in-worker memory-backed {@link EngineWasmBlobStore} whose `clear()`
 * performs best-effort `fill(0)` overwriting on stored `Uint8Array` buffers
 * (copies previously returned to callers remain subject to JS GC).
 */
export function createInMemoryEngineBlobStore(): ClearableEngineBlobStore {
  const blobs = new Map<string, Uint8Array>();
  return {
    readBlob(storageKey) {
      const found = blobs.get(storageKey);
      return found ? found.slice() : null;
    },
    writeBlob(storageKey, bytes) {
      const existing = blobs.get(storageKey);
      existing?.fill(0);
      blobs.set(storageKey, bytes.slice());
    },
    deleteBlob(storageKey) {
      const existing = blobs.get(storageKey);
      existing?.fill(0);
      blobs.delete(storageKey);
    },
    clear() {
      for (const buf of blobs.values()) {
        buf.fill(0);
      }
      blobs.clear();
    },
  };
}

export async function resolveWorkerBlobStore(
  blobsOption:
    | ClosableEngineBlobStore
    | ((
        options: CoLocatedEngineOpenOptions,
      ) => Promise<ClosableEngineBlobStore> | ClosableEngineBlobStore)
    | undefined,
  openOptions: CoLocatedEngineOpenOptions,
): Promise<{
  readonly blobs: ClosableEngineBlobStore;
  readonly owned: ClearableEngineBlobStore | null;
}> {
  if (blobsOption === undefined) {
    const created = createInMemoryEngineBlobStore();
    return { blobs: created, owned: created };
  }
  if (typeof blobsOption === "function") {
    return { blobs: await blobsOption(openOptions), owned: null };
  }
  return { blobs: blobsOption, owned: null };
}

export async function closeBlobsBestEffort(
  blobs: ClosableEngineBlobStore | null | undefined,
): Promise<void> {
  try {
    await blobs?.close?.();
  } catch {
    // Best-effort OPFS SyncAccessHandle release on teardown.
  }
}

export async function closeDatabaseBestEffort(
  backend: CoLocatedDatabaseBackend,
  db: CoLocatedSqliteDatabase,
): Promise<void> {
  try {
    await backend.close(db);
  } catch {
    // Best-effort cleanup on dispose/failure paths.
  }
}

export async function deleteReopenedDatabase(
  backend: CoLocatedDatabaseBackend,
  openOptions: CoLocatedEngineOpenOptions,
): Promise<void> {
  if (openOptions.persistence === "opfs-sahpool") {
    // Persistent OPFS SQLite deletion removes files directly by `dbName`
    // without reopening SQLite with a cipher key.
    await backend.delete(null, openOptions);
    return;
  }
  let db: CoLocatedSqliteDatabase | null = null;
  try {
    db = await backend.open(openOptions);
  } catch {
    // Fall back to deleting without an open handle if reopen fails.
  }
  await backend.delete(db, openOptions);
}

/**
 * Adapts a {@link CoLocatedSqliteDatabase} (`sqlite3.wasm` `oo1.DB`) for
 * `@tearleads/core/engine-wasm`. Throws immediately if `changes()` is absent so
 * DML `rowsAffected` checks can never silently observe `0`.
 */
export function adaptCoLocatedSqliteDatabase(
  db: CoLocatedSqliteDatabase,
): EngineWasmSqliteDatabase {
  if (typeof db.changes !== "function") {
    throw new Error(
      "CoLocatedSqliteDatabase must implement changes(total) for tearleads-engine-wasm.",
    );
  }
  const readChanges = db.changes.bind(db);
  const execInto = db.execInto?.bind(db);
  return {
    changes: (total) => readChanges(total),
    exec: (sql, options) => db.exec(sql, options),
    ...(execInto !== undefined ? { execInto } : {}),
  };
}

/**
 * Instantiates the engine for one open database, with the peer seed of the
 * open options or else the worker's own.
 */
export function createWorkerEngineHost(
  hostOptions: Pick<
    CreateCoLocatedRustEngineWorkerHostOptions,
    "allowLocalSeeding" | "fillRandomBytes" | "nowMs"
  >,
  open: {
    readonly blobs: EngineWasmBlobStore;
    readonly db: CoLocatedSqliteDatabase;
    readonly defaultRuntimePeerSeed: string;
    readonly derivedBlobKey: Uint8Array;
    readonly openOptions: CoLocatedEngineOpenOptions;
    readonly wasmModule: WebAssembly.Module;
  },
): EngineWasmWorkerHost {
  const { openOptions } = open;
  return createEngineWasmWorkerHost({
    ...(hostOptions.allowLocalSeeding === true
      ? { allowLocalSeeding: true }
      : {}),
    blobEncryption: {
      key: open.derivedBlobKey,
      namespace: openOptions.scopeKey,
    },
    blobs: open.blobs,
    database: adaptCoLocatedSqliteDatabase(open.db),
    ...(hostOptions.fillRandomBytes !== undefined
      ? { fillRandomBytes: hostOptions.fillRandomBytes }
      : {}),
    ...(hostOptions.nowMs !== undefined ? { nowMs: hostOptions.nowMs } : {}),
    runtimePeerSeed:
      openOptions.runtimePeerSeed && openOptions.runtimePeerSeed.length > 0
        ? openOptions.runtimePeerSeed
        : open.defaultRuntimePeerSeed,
    wasmModule: open.wasmModule,
  });
}

type OmitCommandId<T> = T extends { readonly id: number }
  ? Omit<T, "id">
  : never;

export type CoLocatedRustEngineCommandRequest = OmitCommandId<
  Exclude<
    CoLocatedRustEngineRequest,
    { readonly method: "open" | "close" | "delete" }
  >
>;

function isClearableStaticStore(
  blobs: unknown,
): blobs is EngineWasmBlobStore & { clear(): void } {
  return (
    blobs !== undefined &&
    typeof blobs === "object" &&
    blobs !== null &&
    "clear" in blobs &&
    typeof Reflect.get(blobs, "clear") === "function"
  );
}

export async function resolveWorkerBlobEncryptionKey(
  openOptions: CoLocatedEngineOpenOptions,
  explicitBlobKey:
    | Uint8Array
    | ((
        options: CoLocatedEngineOpenOptions,
      ) => Promise<Uint8Array> | Uint8Array)
    | undefined,
): Promise<Uint8Array> {
  const candidate =
    explicitBlobKey !== undefined
      ? typeof explicitBlobKey === "function"
        ? await explicitBlobKey(openOptions)
        : explicitBlobKey
      : openOptions.blobKey;
  if (candidate !== undefined) {
    if (!(candidate instanceof Uint8Array) || candidate.byteLength !== 32) {
      throw new Error(
        "Co-located Rust engine worker blobKey must be a 32-byte Uint8Array.",
      );
    }
    return candidate.slice();
  }
  return deriveLocalEngineBlobKey(openOptions.key, openOptions.scopeKey);
}

function assertOptionalBlobKeyValid(blobKey: Uint8Array | undefined): void {
  if (
    blobKey !== undefined &&
    (!(blobKey instanceof Uint8Array) || blobKey.byteLength !== 32)
  ) {
    throw new Error(
      "Co-located Rust engine worker blobKey must be a 32-byte Uint8Array.",
    );
  }
}

export function validateWorkerOpenPolicy(params: {
  readonly openOptions: CoLocatedEngineOpenOptions;
  readonly blobs: unknown;
  readonly deleteBlobs: unknown;
  readonly runtimePeerSeed: string | undefined;
  readonly workerState: CoLocatedRustEngineWorkerState;
}): void {
  if (
    params.openOptions.persistence !== "memory" &&
    params.openOptions.persistence !== "opfs-sahpool"
  ) {
    throw new Error(
      'Co-located Rust engine worker open requires explicit persistence ("memory" or "opfs-sahpool").',
    );
  }
  if (params.openOptions.key.length === 0) {
    throw new Error(
      "Co-located Rust engine worker open requires a non-empty encryption key.",
    );
  }
  assertOptionalBlobKeyValid(params.openOptions.blobKey);
  if (params.openOptions.persistence !== "memory") {
    if (params.blobs === undefined) {
      throw new Error(
        'Persistent opens require an explicit persistent blobs store or factory (omit blobs only with persistence: "memory").',
      );
    }
    if (
      params.deleteBlobs === undefined &&
      !isClearableStaticStore(params.blobs)
    ) {
      throw new Error(
        "Persistent opens with external blobs require a deleteBlobs hook (or a clearable static store) so delete can purge blobs.",
      );
    }
    const effectivePeerSeed =
      params.openOptions.runtimePeerSeed ?? params.runtimePeerSeed;
    if (!effectivePeerSeed) {
      throw new Error(
        'Persistent opens require an explicit runtimePeerSeed from getRuntimePeerSeed (omit only with persistence: "memory").',
      );
    }
  }
  const pinnedScope =
    params.workerState.status !== "disposed"
      ? params.workerState.pinnedStaticScopeKey
      : null;
  if (
    params.blobs !== undefined &&
    typeof params.blobs !== "function" &&
    pinnedScope !== null &&
    pinnedScope !== params.openOptions.scopeKey
  ) {
    throw new Error(
      "A static EngineWasmBlobStore instance cannot be shared across different scopeKeys; pass a blobs factory function instead.",
    );
  }
}

export function resolveDeleteTargetOptions(
  previous: CoLocatedRustEngineWorkerState,
  explicitOptions?: CoLocatedEngineOpenOptions,
): CoLocatedEngineOpenOptions {
  if (
    previous.status === "open" &&
    explicitOptions !== undefined &&
    (previous.openOptions.dbName !== explicitOptions.dbName ||
      previous.openOptions.scopeKey !== explicitOptions.scopeKey)
  ) {
    throw new Error(
      "Cannot delete a different database while another database is open; close the active database first.",
    );
  }
  const target =
    explicitOptions ??
    (previous.status === "open" || previous.status === "failed"
      ? previous.openOptions
      : previous.status === "closed"
        ? previous.lastOpenOptions
        : null);
  if (target === null) {
    throw new Error(
      "No open or previously closed database scope to delete; pass explicit options to delete an unopened database.",
    );
  }
  return target;
}

export function buildDeletedTransition(params: {
  readonly previous: CoLocatedRustEngineWorkerState;
  readonly targetOptions: CoLocatedEngineOpenOptions;
  readonly blobs: unknown;
  readonly pinnedStaticScopeKey: string | null;
  readonly purgedExternal: boolean;
}): {
  readonly type: "DELETED";
  readonly unpinStaticScope: boolean;
  readonly clearLastOpenOptions: boolean;
} {
  const isStaticStore =
    params.blobs !== undefined && typeof params.blobs !== "function";
  const unpinStaticScope =
    !isStaticStore ||
    (params.purgedExternal &&
      params.pinnedStaticScopeKey === params.targetOptions.scopeKey);
  const prevLast =
    params.previous.status === "open" || params.previous.status === "failed"
      ? params.previous.openOptions
      : params.previous.status === "closed"
        ? params.previous.lastOpenOptions
        : null;
  const clearLastOpenOptions =
    prevLast === null ||
    (prevLast.dbName === params.targetOptions.dbName &&
      prevLast.scopeKey === params.targetOptions.scopeKey);
  return { clearLastOpenOptions, type: "DELETED", unpinStaticScope };
}

export async function purgeExternalBlobStore(params: {
  readonly blobs:
    | EngineWasmBlobStore
    | ((
        options: CoLocatedEngineOpenOptions,
      ) => Promise<EngineWasmBlobStore> | EngineWasmBlobStore)
    | undefined;
  readonly deleteBlobs:
    | ((
        scopeKey: string,
        persistence?: CoLocatedEngineOpenOptions["persistence"],
      ) => Promise<void> | void)
    | undefined;
  readonly persistence: CoLocatedEngineOpenOptions["persistence"];
  readonly pinnedStaticScopeKey: string | null;
  readonly scopeKey: string;
}): Promise<boolean> {
  if (params.deleteBlobs) {
    await params.deleteBlobs(params.scopeKey, params.persistence);
    return true;
  }
  if (
    params.pinnedStaticScopeKey === params.scopeKey &&
    isClearableStaticStore(params.blobs)
  ) {
    params.blobs.clear();
    return true;
  }
  return false;
}

export function dispatchRustEngineCommand(
  engine: ExtraEngineHost,
  request: CoLocatedRustEngineCommandRequest,
  syncRunner?: CoLocatedRustSyncEffectRunner,
): CoLocatedRustEngineResultPayload {
  switch (request.method) {
    case "version":
      return { kind: "version", version: engine.version() };
    case "migrateSchema":
      return { kind: "migrated", result: engine.migrateSchema() };
    case "upsertContainer":
      return {
        id: engine.upsertContainer(request.params).id,
        kind: "containerUpserted",
      };
    case "listContainers":
      return {
        containers: engine.listContainers(request.organizationId),
        kind: "containers",
      };
    case "saveDocument": {
      const result = engine.saveDocument(request.params);
      kickActiveSyncAfterWrite(engine, syncRunner);
      return { kind: "documentSaved", result };
    }
    case "readDocument":
      return {
        document: engine.readDocument(request.localId),
        kind: "documentRead",
      };
    case "listDocuments":
      return {
        documents: engine.listDocuments(request.containerId),
        kind: "documents",
      };
    case "searchDocuments":
      return {
        kind: "searchResults",
        localIds: engine.searchDocuments(request.query, request.limit),
      };
    case "queryCalendar":
      return {
        items: engine.queryCalendar(request.startDate, request.endDate),
        kind: "calendarItems",
      };
    case "writeBlob":
      return {
        byteLength: engine.writeBlob(request.storageKey, request.bytes)
          .byteLength,
        kind: "blobWritten",
      };
    case "readBlob":
      return {
        bytes: engine.readBlob(request.storageKey),
        kind: "blobRead",
      };
    case "deleteBlob":
      engine.deleteBlob(request.storageKey);
      return { kind: "blobDeleted" };
    case "exportBackup":
      return {
        kind: "backupExported",
        result: engine.exportBackup(request.options),
      };
    case "inspectBackup":
      return {
        kind: "backupInspected",
        result: engine.inspectBackup(request.archiveBytes, request.password),
      };
    case "restoreBackup": {
      const result = engine.restoreBackup(
        request.archiveBytes,
        request.options,
      );
      // As after a restore in parts.
      kickActiveSyncAfterWrite(engine, syncRunner);
      return { kind: "backupRestored", result };
    }
    case "syncStart":
    case "syncSetSession":
    case "syncInstallCredentials":
    case "syncNow":
    case "syncStatus":
    case "syncLogout":
    case "syncSetOnline":
      return dispatchRustSyncCommand(engine, request, syncRunner);
    default:
      return dispatchExtraEngineCommand(engine, request, syncRunner);
  }
}
