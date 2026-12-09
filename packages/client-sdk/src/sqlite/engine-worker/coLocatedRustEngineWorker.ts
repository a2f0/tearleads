import {
  createEngineWasmHost,
  type EngineWasmBlobStore,
  type EngineWasmHost,
  type EngineWasmSqliteDatabase,
} from "@tearleads/core/engine-wasm";
import type { CoLocatedDatabaseBackend } from "./coLocatedEngineWorker";
import {
  type ClearableEngineBlobStore,
  type CoLocatedRustEngineRequest,
  type CoLocatedRustEngineResponse,
  type CoLocatedRustEngineResultPayload,
  type CoLocatedRustEngineWorkerState,
  INITIAL_CO_LOCATED_RUST_ENGINE_WORKER_STATE,
  isCoLocatedRustEngineRequest,
  transitionCoLocatedRustEngineWorkerState,
} from "./coLocatedRustEngineProtocol";
import type { CoLocatedSqliteDatabase } from "./coLocatedStorageBridge";
import type { CoLocatedEngineOpenOptions } from "./protocol";

export interface CoLocatedRustEngineWorkerScope {
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ): void;
  removeEventListener?(
    type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ): void;
  postMessage(
    message: CoLocatedRustEngineResponse,
    transfer?: Transferable[],
  ): void;
}

export interface CreateCoLocatedRustEngineWorkerHostOptions {
  readonly backend: CoLocatedDatabaseBackend;
  readonly wasmModule:
    | WebAssembly.Module
    | BufferSource
    | (() => Promise<WebAssembly.Module | BufferSource>);
  readonly blobs?:
    | EngineWasmBlobStore
    | ((
        options: CoLocatedEngineOpenOptions,
      ) => Promise<EngineWasmBlobStore> | EngineWasmBlobStore);
  readonly nowMs?: () => number;
  readonly fillRandomBytes?: (dest: Uint8Array) => void;
}

export interface CoLocatedRustEngineWorkerHost {
  readonly state: CoLocatedRustEngineWorkerState;
  dispatch(
    request: CoLocatedRustEngineRequest,
  ): Promise<CoLocatedRustEngineResponse>;
  attach(scope: CoLocatedRustEngineWorkerScope): () => void;
  dispose(): void;
}

function describeError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}

function collectTransferables(
  response: CoLocatedRustEngineResponse,
): Transferable[] {
  if (!response.ok || response.payload.kind !== "backupExported") {
    return [];
  }
  const { bytes } = response.payload.result;
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return [bytes.buffer];
  }
  return [];
}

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

/** Adapts a {@link CoLocatedSqliteDatabase} (`sqlite3.wasm` `oo1.DB`) for `@tearleads/core/engine-wasm`. */
export function adaptCoLocatedSqliteDatabase(
  db: CoLocatedSqliteDatabase,
): EngineWasmSqliteDatabase {
  return {
    exec(sql, options) {
      return db.exec(sql, options);
    },
    changes(total) {
      return db.changes?.(total) ?? 0;
    },
  };
}

class CoLocatedRustEngineWorkerHostImpl
  implements CoLocatedRustEngineWorkerHost
{
  private workerState: CoLocatedRustEngineWorkerState =
    INITIAL_CO_LOCATED_RUST_ENGINE_WORKER_STATE;
  private compiledModule: WebAssembly.Module | null = null;
  private staticBlobsScopeKey: string | null = null;
  private openGeneration = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly options: CreateCoLocatedRustEngineWorkerHostOptions,
  ) {}

  get state(): CoLocatedRustEngineWorkerState {
    return this.workerState;
  }

  dispatch(
    request: CoLocatedRustEngineRequest,
  ): Promise<CoLocatedRustEngineResponse> {
    let resolveResponse!: (response: CoLocatedRustEngineResponse) => void;
    const responsePromise = new Promise<CoLocatedRustEngineResponse>(
      (resolve) => {
        resolveResponse = resolve;
      },
    );

    this.queue = this.queue.then(async () => {
      try {
        const payload = await this.handleRequest(request);
        resolveResponse({ id: request.id, ok: true, payload });
      } catch (error: unknown) {
        resolveResponse({
          error: describeError(error),
          id: request.id,
          ok: false,
        });
      }
    });

    return responsePromise;
  }

  attach(scope: CoLocatedRustEngineWorkerScope): () => void {
    const listener = (event: MessageEvent<unknown>) => {
      if (!isCoLocatedRustEngineRequest(event.data)) {
        return;
      }
      void this.dispatch(event.data).then((response) => {
        const transfer = collectTransferables(response);
        if (transfer.length > 0) {
          scope.postMessage(response, transfer);
        } else {
          scope.postMessage(response);
        }
      });
    };
    scope.addEventListener("message", listener);
    return () => {
      scope.removeEventListener?.("message", listener);
    };
  }

  dispose(): void {
    this.openGeneration += 1;
    const previous =
      this.workerState.status === "open" ? this.workerState : null;
    if (previous) {
      previous.engine.dispose();
      previous.ownedBlobs?.clear();
    }
    this.workerState = transitionCoLocatedRustEngineWorkerState(
      this.workerState,
      { type: "DISPOSED" },
    );
    if (previous) {
      void this.closeDbBestEffort(previous.db);
    }
  }

  private async closeDbBestEffort(db: CoLocatedSqliteDatabase): Promise<void> {
    try {
      await this.options.backend.close(db);
    } catch {
      // Best-effort cleanup on dispose/failure paths.
    }
  }

  private isStaleOrDisposed(generation: number): boolean {
    return (
      this.workerState.status === "disposed" ||
      generation !== this.openGeneration
    );
  }

  private async resolveWasmModule(): Promise<WebAssembly.Module> {
    if (this.compiledModule) {
      return this.compiledModule;
    }
    const raw =
      typeof this.options.wasmModule === "function"
        ? await this.options.wasmModule()
        : this.options.wasmModule;
    this.compiledModule =
      raw instanceof WebAssembly.Module ? raw : await WebAssembly.compile(raw);
    return this.compiledModule;
  }

  private async resolveBlobs(openOptions: CoLocatedEngineOpenOptions): Promise<{
    readonly blobs: EngineWasmBlobStore;
    readonly owned: ClearableEngineBlobStore | null;
  }> {
    if (this.options.blobs === undefined) {
      if (openOptions.persistence !== "memory") {
        throw new Error(
          'Persistent opens require an explicit persistent blobs store or factory (omit blobs only with persistence: "memory").',
        );
      }
      const created = createInMemoryEngineBlobStore();
      return { blobs: created, owned: created };
    }
    if (typeof this.options.blobs === "function") {
      return { blobs: await this.options.blobs(openOptions), owned: null };
    }
    if (
      this.staticBlobsScopeKey !== null &&
      this.staticBlobsScopeKey !== openOptions.scopeKey
    ) {
      throw new Error(
        "A static EngineWasmBlobStore instance cannot be shared across different scopeKeys; pass a blobs factory function instead.",
      );
    }
    this.staticBlobsScopeKey = openOptions.scopeKey;
    return { blobs: this.options.blobs, owned: null };
  }

  private async openDatabase(
    openOptions: CoLocatedEngineOpenOptions,
  ): Promise<CoLocatedRustEngineResultPayload> {
    const generation = ++this.openGeneration;
    if (this.workerState.status === "open") {
      const previous = this.workerState;
      previous.engine.dispose();
      previous.ownedBlobs?.clear();
      this.workerState = transitionCoLocatedRustEngineWorkerState(
        this.workerState,
        { type: "CLOSED" },
      );
      await this.options.backend.close(previous.db);
      if (this.isStaleOrDisposed(generation)) {
        throw new Error("Co-located Rust engine worker has been disposed.");
      }
    }

    const wasmModule = await this.resolveWasmModule();
    if (this.isStaleOrDisposed(generation)) {
      throw new Error("Co-located Rust engine worker has been disposed.");
    }

    const db = await this.options.backend.open(openOptions);
    let ownedBlobs: ClearableEngineBlobStore | null = null;
    let engine: EngineWasmHost | null = null;
    try {
      if (this.isStaleOrDisposed(generation)) {
        throw new Error("Co-located Rust engine worker has been disposed.");
      }
      const resolvedBlobs = await this.resolveBlobs(openOptions);
      ownedBlobs = resolvedBlobs.owned;
      if (this.isStaleOrDisposed(generation)) {
        throw new Error("Co-located Rust engine worker has been disposed.");
      }
      engine = createEngineWasmHost({
        blobs: resolvedBlobs.blobs,
        database: adaptCoLocatedSqliteDatabase(db),
        ...(this.options.fillRandomBytes !== undefined
          ? { fillRandomBytes: this.options.fillRandomBytes }
          : {}),
        ...(this.options.nowMs !== undefined
          ? { nowMs: this.options.nowMs }
          : {}),
        wasmModule,
      });
      const version = engine.version();
      this.workerState = transitionCoLocatedRustEngineWorkerState(
        this.workerState,
        {
          db,
          engine,
          ownedBlobs,
          scopeKey: openOptions.scopeKey,
          type: "OPENED",
        },
      );
      return { kind: "opened", version };
    } catch (error) {
      engine?.dispose();
      ownedBlobs?.clear();
      await this.closeDbBestEffort(db);
      throw error;
    }
  }

  private async teardown(
    mode: "close" | "delete",
  ): Promise<CoLocatedRustEngineResultPayload> {
    this.openGeneration += 1;
    const previous =
      this.workerState.status === "open" ? this.workerState : null;
    if (previous) {
      previous.engine.dispose();
      previous.ownedBlobs?.clear();
    }
    this.workerState = transitionCoLocatedRustEngineWorkerState(
      this.workerState,
      { type: "CLOSED" },
    );
    if (mode === "delete") {
      await this.options.backend.delete(previous?.db ?? null);
      return { kind: "deleted" };
    }
    await this.options.backend.close(previous?.db ?? null);
    return { kind: "closed" };
  }

  private async handleRequest(
    request: CoLocatedRustEngineRequest,
  ): Promise<CoLocatedRustEngineResultPayload> {
    if (this.workerState.status === "disposed") {
      throw new Error("Co-located Rust engine worker has been disposed.");
    }
    switch (request.method) {
      case "open":
        return this.openDatabase(request.options);
      case "close":
        return this.teardown("close");
      case "delete":
        return this.teardown("delete");
      default:
        return this.runEngineCommand(request);
    }
  }

  private async runEngineCommand(
    request: Exclude<
      CoLocatedRustEngineRequest,
      { readonly method: "open" | "close" | "delete" }
    >,
  ): Promise<CoLocatedRustEngineResultPayload> {
    if (this.workerState.status !== "open") {
      throw new Error(
        `Co-located Rust engine worker is not open (status: ${this.workerState.status}).`,
      );
    }
    const { db, engine, ownedBlobs } = this.workerState;
    try {
      return this.executeEngineMethod(engine, request);
    } catch (error: unknown) {
      if (engine.state.status !== "ready") {
        this.openGeneration += 1;
        ownedBlobs?.clear();
        this.workerState = transitionCoLocatedRustEngineWorkerState(
          this.workerState,
          { reason: describeError(error), type: "ENGINE_FAILED" },
        );
        await this.closeDbBestEffort(db);
      }
      throw error;
    }
  }

  private executeEngineMethod(
    engine: EngineWasmHost,
    request: Exclude<
      CoLocatedRustEngineRequest,
      { readonly method: "open" | "close" | "delete" }
    >,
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
      case "saveDocument":
        return {
          kind: "documentSaved",
          result: engine.saveDocument(request.params),
        };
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
      case "restoreBackup":
        return {
          kind: "backupRestored",
          result: engine.restoreBackup(request.archiveBytes, request.options),
        };
    }
  }
}

/**
 * Creates the browser Dedicated Worker host that co-locates the compiled Rust
 * `tearleads-engine-wasm` module (`loro` + 74-table schema + 26 projectors +
 * FTS5 + `.tbu` v19 backup/restore) alongside `sqlite3.wasm` (`opfs-sahpool`
 * + ChaCha20) and synchronous blob storage in a single worker thread.
 */
export function createCoLocatedRustEngineWorkerHost(
  options: CreateCoLocatedRustEngineWorkerHostOptions,
): CoLocatedRustEngineWorkerHost {
  return new CoLocatedRustEngineWorkerHostImpl(options);
}
