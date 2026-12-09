import {
  createEngineWasmHost,
  type EngineWasmBlobStore,
  type EngineWasmHost,
  type EngineWasmSqliteDatabase,
} from "@tearleads/core/engine-wasm";
import type { CoLocatedDatabaseBackend } from "./coLocatedEngineWorker";
import {
  type CoLocatedRustEngineCommandRequest,
  describeWorkerError,
  dispatchRustEngineCommand,
  postWorkerResponseSafely,
  purgeExternalBlobStore,
  resolveDeleteTargetOptions,
  validateWorkerOpenPolicy,
} from "./coLocatedRustEngineDispatch";
import {
  type ClearableEngineBlobStore,
  type CoLocatedRustEngineRequest,
  type CoLocatedRustEngineResponse,
  type CoLocatedRustEngineResultPayload,
  type CoLocatedRustEngineWorkerState,
  extractMalformedRequestId,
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
  /**
   * Synchronous blob store (or per-open factory). A static instance stays
   * pinned to its first successfully opened `scopeKey` across `close`/`failed`
   * until `delete` purges it via `deleteBlobs` or `clear()`; pass a factory
   * function when serving multiple scopes on one worker host.
   */
  readonly blobs?:
    | EngineWasmBlobStore
    | ((
        options: CoLocatedEngineOpenOptions,
      ) => Promise<EngineWasmBlobStore> | EngineWasmBlobStore);
  /**
   * Optional hook invoked during `delete` to purge caller-managed blob storage
   * for `scopeKey` (host-created in-memory blob stores are cleared automatically).
   */
  readonly deleteBlobs?: (scopeKey: string) => Promise<void> | void;
  /**
   * Device/runtime-local secret CRDT peer seed forwarded to
   * `createEngineWasmHost`. Required for non-memory opens so Loro version
   * vectors do not accumulate a new peer after every reload; omitting it on
   * `"memory"` opens falls back to one random UUID per worker host instance.
   */
  readonly runtimePeerSeed?: string;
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
  return {
    exec(sql, options) {
      return db.exec(sql, options);
    },
    changes(total) {
      return readChanges(total);
    },
  };
}

class CoLocatedRustEngineWorkerHostImpl
  implements CoLocatedRustEngineWorkerHost
{
  private readonly defaultRuntimePeerSeed: string;
  private workerState: CoLocatedRustEngineWorkerState =
    INITIAL_CO_LOCATED_RUST_ENGINE_WORKER_STATE;
  private compiledModule: WebAssembly.Module | null = null;
  private openGeneration = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly options: CreateCoLocatedRustEngineWorkerHostOptions,
  ) {
    this.defaultRuntimePeerSeed =
      options.runtimePeerSeed && options.runtimePeerSeed.length > 0
        ? options.runtimePeerSeed
        : crypto.randomUUID();
  }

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
          error: describeWorkerError(error),
          id: request.id,
          ok: false,
        });
      }
    });

    return responsePromise;
  }

  attach(scope: CoLocatedRustEngineWorkerScope): () => void {
    const post = scope.postMessage.bind(scope);
    const listener = (event: MessageEvent<unknown>) => {
      if (!isCoLocatedRustEngineRequest(event.data)) {
        const malformedId = extractMalformedRequestId(event.data);
        if (malformedId !== null) {
          postWorkerResponseSafely(post, {
            error: "Invalid co-located Rust engine request payload.",
            id: malformedId,
            ok: false,
          });
        }
        return;
      }
      void this.dispatch(event.data).then((response) => {
        postWorkerResponseSafely(post, response);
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
      const created = createInMemoryEngineBlobStore();
      return { blobs: created, owned: created };
    }
    if (typeof this.options.blobs === "function") {
      return { blobs: await this.options.blobs(openOptions), owned: null };
    }
    return { blobs: this.options.blobs, owned: null };
  }

  private async openDatabase(
    openOptions: CoLocatedEngineOpenOptions,
  ): Promise<CoLocatedRustEngineResultPayload> {
    validateWorkerOpenPolicy({
      blobs: this.options.blobs,
      deleteBlobs: this.options.deleteBlobs,
      openOptions,
      runtimePeerSeed: this.options.runtimePeerSeed,
      workerState: this.workerState,
    });
    const generation = ++this.openGeneration;
    if (this.workerState.status === "open") {
      const previous = this.workerState;
      previous.engine.dispose();
      previous.ownedBlobs?.clear();
      this.workerState = transitionCoLocatedRustEngineWorkerState(
        this.workerState,
        { type: "CLOSED" },
      );
      await this.closeDbBestEffort(previous.db);
      if (this.isStaleOrDisposed(generation)) {
        throw new Error("Co-located Rust engine worker has been disposed.");
      }
    }

    let db: CoLocatedSqliteDatabase | null = null;
    let ownedBlobs: ClearableEngineBlobStore | null = null;
    let engine: EngineWasmHost | null = null;
    try {
      const wasmModule = await this.resolveWasmModule();
      if (this.isStaleOrDisposed(generation)) {
        throw new Error("Co-located Rust engine worker has been disposed.");
      }
      db = await this.options.backend.open(openOptions);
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
        runtimePeerSeed: this.defaultRuntimePeerSeed,
        wasmModule,
      });
      const version = engine.version();
      const pinStaticScope =
        this.options.blobs !== undefined &&
        typeof this.options.blobs !== "function";
      this.workerState = transitionCoLocatedRustEngineWorkerState(
        this.workerState,
        {
          db,
          engine,
          openOptions,
          ownedBlobs,
          pinStaticScope,
          scopeKey: openOptions.scopeKey,
          type: "OPENED",
        },
      );
      return { kind: "opened", version };
    } catch (error) {
      engine?.dispose();
      ownedBlobs?.clear();
      if (db !== null) {
        await this.closeDbBestEffort(db);
      }
      this.workerState = transitionCoLocatedRustEngineWorkerState(
        this.workerState,
        { type: "OPEN_FAILED" },
      );
      throw error;
    }
  }

  private async deleteReopenedDatabase(
    openOptions: CoLocatedEngineOpenOptions,
  ): Promise<void> {
    let db: CoLocatedSqliteDatabase | null = null;
    try {
      db = await this.options.backend.open(openOptions);
    } catch {
      // Fall back to deleting without an open handle if reopen fails.
    }
    await this.options.backend.delete(db);
  }

  private async closeDatabase(): Promise<CoLocatedRustEngineResultPayload> {
    this.openGeneration += 1;
    const previous = this.workerState;
    if (previous.status === "open") {
      previous.engine.dispose();
      previous.ownedBlobs?.clear();
    }
    this.workerState = transitionCoLocatedRustEngineWorkerState(
      this.workerState,
      { type: "CLOSED" },
    );
    await this.options.backend.close(
      previous.status === "open" ? previous.db : null,
    );
    return { kind: "closed" };
  }

  private async deleteDatabase(
    explicitOptions?: CoLocatedEngineOpenOptions,
  ): Promise<CoLocatedRustEngineResultPayload> {
    this.openGeneration += 1;
    const previous = this.workerState;
    const targetOptions = resolveDeleteTargetOptions(previous, explicitOptions);
    if (targetOptions === null) {
      throw new Error(
        "No open or previously closed database scope to delete; pass explicit options to delete an unopened database.",
      );
    }
    const sameOpenDb =
      previous.status === "open" &&
      previous.openOptions.dbName === targetOptions.dbName &&
      previous.openOptions.scopeKey === targetOptions.scopeKey;
    if (previous.status === "open") {
      previous.engine.dispose();
      previous.ownedBlobs?.clear();
      if (!sameOpenDb) {
        await this.closeDbBestEffort(previous.db);
      }
    }
    await (sameOpenDb && previous.status === "open"
      ? this.options.backend.delete(previous.db)
      : this.deleteReopenedDatabase(targetOptions));
    const pinnedStaticScopeKey =
      previous.status !== "disposed" ? previous.pinnedStaticScopeKey : null;
    const purgedExternal = await purgeExternalBlobStore({
      blobs: this.options.blobs,
      deleteBlobs: this.options.deleteBlobs,
      pinnedStaticScopeKey,
      scopeKey: targetOptions.scopeKey,
    });
    const isStaticStore =
      this.options.blobs !== undefined &&
      typeof this.options.blobs !== "function";
    const unpinStaticScope =
      !isStaticStore ||
      (purgedExternal && pinnedStaticScopeKey === targetOptions.scopeKey);
    this.workerState = transitionCoLocatedRustEngineWorkerState(
      this.workerState,
      { type: "DELETED", unpinStaticScope },
    );
    return { kind: "deleted" };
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
        return this.closeDatabase();
      case "delete":
        return this.deleteDatabase(request.options);
      default:
        return this.runEngineCommand(request);
    }
  }

  private async runEngineCommand(
    request: CoLocatedRustEngineCommandRequest,
  ): Promise<CoLocatedRustEngineResultPayload> {
    if (this.workerState.status !== "open") {
      throw new Error(
        `Co-located Rust engine worker is not open (status: ${this.workerState.status}).`,
      );
    }
    const { db, engine, openOptions, ownedBlobs, scopeKey } = this.workerState;
    try {
      return dispatchRustEngineCommand(engine, request);
    } catch (error: unknown) {
      if (engine.state.status !== "ready") {
        this.openGeneration += 1;
        ownedBlobs?.clear();
        this.workerState = transitionCoLocatedRustEngineWorkerState(
          this.workerState,
          {
            openOptions,
            reason: describeWorkerError(error),
            scopeKey,
            type: "ENGINE_FAILED",
          },
        );
        await this.closeDbBestEffort(db);
      }
      throw error;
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
