import {
  createEngineWasmHost,
  type EngineWasmHost,
  EngineWasmTrappedError,
} from "@tearleads/core/engine-wasm";
import type { CoLocatedDatabaseBackend } from "./coLocatedEngineWorker";
import {
  adaptCoLocatedSqliteDatabase,
  buildDeletedTransition,
  type CoLocatedRustEngineCommandRequest,
  closeBlobsBestEffort,
  closeDatabaseBestEffort,
  deleteReopenedDatabase,
  describeWorkerError,
  dispatchRustEngineCommand,
  postWorkerResponseSafely,
  purgeExternalBlobStore,
  resolveDeleteTargetOptions,
  resolveWorkerBlobEncryptionKey,
  resolveWorkerBlobStore,
  validateWorkerOpenPolicy,
} from "./coLocatedRustEngineDispatch";
import {
  type ClearableEngineBlobStore,
  type ClosableEngineBlobStore,
  type CoLocatedRustEngineRequest,
  type CoLocatedRustEngineResponse,
  type CoLocatedRustEngineResultPayload,
  type CoLocatedRustEngineWorkerMessage,
  type CoLocatedRustEngineWorkerState,
  extractMalformedRequestId,
  INITIAL_CO_LOCATED_RUST_ENGINE_WORKER_STATE,
  isCoLocatedRustEngineRequest,
  transitionCoLocatedRustEngineWorkerState,
} from "./coLocatedRustEngineProtocol";
import {
  CoLocatedRustSyncEffectRunner,
  type CoLocatedSyncNetworkOptions,
} from "./coLocatedRustSyncRunner";
import type { CoLocatedSqliteDatabase } from "./coLocatedStorageBridge";
import type { CoLocatedEngineOpenOptions } from "./protocol";

export type {
  CoLocatedSyncNetworkOptions,
  CoLocatedSyncWebSocketLike,
} from "./coLocatedRustSyncRunner";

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
    message: CoLocatedRustEngineWorkerMessage,
    transfer?: Transferable[],
  ): void;
}

export interface CreateCoLocatedRustEngineWorkerHostOptions {
  readonly backend: CoLocatedDatabaseBackend;
  readonly wasmModule:
    | WebAssembly.Module
    | BufferSource
    | (() => Promise<WebAssembly.Module | BufferSource>);
  /** Synchronous blob store (or per-open factory); static stores stay pinned to their first `scopeKey` until purged. */
  readonly blobs?:
    | ClosableEngineBlobStore
    | ((
        options: CoLocatedEngineOpenOptions,
      ) => Promise<ClosableEngineBlobStore> | ClosableEngineBlobStore);
  /** Explicit 32-byte AES-256-GCM key (or factory); defaults to HKDF-SHA-256 over `(key, scopeKey)`. */
  readonly blobKey?:
    | Uint8Array
    | ((
        options: CoLocatedEngineOpenOptions,
      ) => Promise<Uint8Array> | Uint8Array);
  /** Hook invoked during `delete` to purge caller-managed blob storage for `scopeKey`. */
  readonly deleteBlobs?: (
    scopeKey: string,
    persistence?: CoLocatedEngineOpenOptions["persistence"],
  ) => Promise<void> | void;
  /** Device-local CRDT peer seed (required for non-memory opens so Loro peers stay stable). */
  readonly runtimePeerSeed?: string;
  readonly nowMs?: () => number;
  readonly fillRandomBytes?: (dest: Uint8Array) => void;
  /** Async `fetch`, `WebSocket`, timer, and invalidation callbacks driving `WasmSyncRuntime`. */
  readonly syncNetwork?: CoLocatedSyncNetworkOptions;
}

export interface CoLocatedRustEngineWorkerHost {
  readonly state: CoLocatedRustEngineWorkerState;
  dispatch(
    request: CoLocatedRustEngineRequest,
  ): Promise<CoLocatedRustEngineResponse>;
  attach(scope: CoLocatedRustEngineWorkerScope): () => void;
  dispose(): void;
}

export {
  adaptCoLocatedSqliteDatabase,
  createInMemoryEngineBlobStore,
} from "./coLocatedRustEngineDispatch";

class CoLocatedRustEngineWorkerHostImpl
  implements CoLocatedRustEngineWorkerHost
{
  private readonly defaultRuntimePeerSeed: string;
  private readonly syncRunner: CoLocatedRustSyncEffectRunner;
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
    this.syncRunner = new CoLocatedRustSyncEffectRunner(
      {
        runSerializedSyncCallback: (fn) => this.runSerializedSyncCallback(fn),
      },
      options.syncNetwork,
    );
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
    this.syncRunner.stop();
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
      void closeBlobsBestEffort(previous.blobs);
      void closeDatabaseBestEffort(this.options.backend, previous.db);
    }
  }

  private assertNotStale(generation: number): void {
    if (
      this.workerState.status === "disposed" ||
      generation !== this.openGeneration
    ) {
      throw new Error("Co-located Rust engine worker has been disposed.");
    }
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

  private async teardownOpenBeforeReopen(generation: number): Promise<void> {
    if (this.workerState.status !== "open") {
      return;
    }
    const previous = this.workerState;
    previous.engine.dispose();
    previous.ownedBlobs?.clear();
    this.workerState = transitionCoLocatedRustEngineWorkerState(
      this.workerState,
      { type: "CLOSED" },
    );
    await closeBlobsBestEffort(previous.blobs);
    await closeDatabaseBestEffort(this.options.backend, previous.db);
    this.assertNotStale(generation);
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
    this.syncRunner.stop();
    await this.teardownOpenBeforeReopen(generation);

    let db: CoLocatedSqliteDatabase | null = null;
    let openedBlobs: ClosableEngineBlobStore | null = null;
    let ownedBlobs: ClearableEngineBlobStore | null = null;
    let engine: EngineWasmHost | null = null;
    let derivedBlobKey: Uint8Array | null = null;
    try {
      const wasmModule = await this.resolveWasmModule();
      this.assertNotStale(generation);
      db = await this.options.backend.open(openOptions);
      this.assertNotStale(generation);
      const resolvedBlobs = await resolveWorkerBlobStore(
        this.options.blobs,
        openOptions,
      );
      openedBlobs = resolvedBlobs.blobs;
      ownedBlobs = resolvedBlobs.owned;
      this.assertNotStale(generation);
      derivedBlobKey = await resolveWorkerBlobEncryptionKey(
        openOptions,
        this.options.blobKey,
      );
      this.assertNotStale(generation);
      const effectivePeerSeed =
        openOptions.runtimePeerSeed && openOptions.runtimePeerSeed.length > 0
          ? openOptions.runtimePeerSeed
          : this.defaultRuntimePeerSeed;
      engine = createEngineWasmHost({
        blobEncryption: {
          key: derivedBlobKey,
          namespace: openOptions.scopeKey,
        },
        blobs: resolvedBlobs.blobs,
        database: adaptCoLocatedSqliteDatabase(db),
        ...(this.options.fillRandomBytes !== undefined
          ? { fillRandomBytes: this.options.fillRandomBytes }
          : {}),
        ...(this.options.nowMs !== undefined
          ? { nowMs: this.options.nowMs }
          : {}),
        runtimePeerSeed: effectivePeerSeed,
        wasmModule,
      });
      const version = engine.version();
      const pinStaticScope =
        this.options.blobs !== undefined &&
        typeof this.options.blobs !== "function";
      this.workerState = transitionCoLocatedRustEngineWorkerState(
        this.workerState,
        {
          blobs: resolvedBlobs.blobs,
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
      await closeBlobsBestEffort(openedBlobs);
      if (db !== null) {
        await closeDatabaseBestEffort(this.options.backend, db);
      }
      this.workerState = transitionCoLocatedRustEngineWorkerState(
        this.workerState,
        { attemptedOptions: openOptions, type: "OPEN_FAILED" },
      );
      throw error;
    } finally {
      derivedBlobKey?.fill(0);
    }
  }

  private async closeDatabase(): Promise<CoLocatedRustEngineResultPayload> {
    this.openGeneration += 1;
    this.syncRunner.stop();
    const previous = this.workerState;
    if (previous.status === "open") {
      previous.engine.dispose();
      previous.ownedBlobs?.clear();
    }
    this.workerState = transitionCoLocatedRustEngineWorkerState(
      this.workerState,
      { type: "CLOSED" },
    );
    if (previous.status === "open") {
      await closeBlobsBestEffort(previous.blobs);
    }
    await this.options.backend.close(
      previous.status === "open" ? previous.db : null,
    );
    return { kind: "closed" };
  }

  private async deleteDatabase(
    explicitOptions?: CoLocatedEngineOpenOptions,
  ): Promise<CoLocatedRustEngineResultPayload> {
    const previous = this.workerState;
    const targetOptions = resolveDeleteTargetOptions(previous, explicitOptions);
    this.openGeneration += 1;
    this.syncRunner.stop();
    const pinnedStaticScopeKey =
      previous.status !== "disposed" ? previous.pinnedStaticScopeKey : null;
    if (previous.status === "open") {
      previous.engine.dispose();
      previous.ownedBlobs?.clear();
      this.workerState = transitionCoLocatedRustEngineWorkerState(
        this.workerState,
        { type: "CLOSED" },
      );
      await closeBlobsBestEffort(previous.blobs);
      await this.options.backend.delete(previous.db);
    } else {
      await deleteReopenedDatabase(this.options.backend, targetOptions);
    }
    const purgedExternal = await purgeExternalBlobStore({
      blobs: this.options.blobs,
      deleteBlobs: this.options.deleteBlobs,
      persistence: targetOptions.persistence,
      pinnedStaticScopeKey,
      scopeKey: targetOptions.scopeKey,
    });
    this.workerState = transitionCoLocatedRustEngineWorkerState(
      this.workerState,
      buildDeletedTransition({
        blobs: this.options.blobs,
        pinnedStaticScopeKey,
        previous,
        purgedExternal,
        targetOptions,
      }),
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

  private async handleEngineTrap(
    error: unknown,
    openState: Extract<CoLocatedRustEngineWorkerState, { status: "open" }>,
  ): Promise<void> {
    this.openGeneration += 1;
    this.syncRunner.stop();
    openState.ownedBlobs?.clear();
    this.workerState = transitionCoLocatedRustEngineWorkerState(
      this.workerState,
      {
        openOptions: openState.openOptions,
        reason: describeWorkerError(error),
        scopeKey: openState.scopeKey,
        type: "ENGINE_FAILED",
      },
    );
    await closeBlobsBestEffort(openState.blobs);
    await closeDatabaseBestEffort(this.options.backend, openState.db);
  }

  private async runEngineCommand(
    request: CoLocatedRustEngineCommandRequest,
  ): Promise<CoLocatedRustEngineResultPayload> {
    if (this.workerState.status !== "open") {
      throw new Error(
        `Co-located Rust engine worker is not open (status: ${this.workerState.status}).`,
      );
    }
    const openState = this.workerState;
    try {
      return dispatchRustEngineCommand(
        openState.engine,
        request,
        this.syncRunner,
      );
    } catch (error: unknown) {
      if (error instanceof EngineWasmTrappedError) {
        await this.handleEngineTrap(error, openState);
      }
      throw error;
    }
  }

  private runSerializedSyncCallback(
    fn: (engine: EngineWasmHost) => unknown,
  ): Promise<void> {
    const next = this.queue
      .then(async () => {
        if (this.workerState.status !== "open") {
          return;
        }
        const openState = this.workerState;
        try {
          fn(openState.engine);
        } catch (error: unknown) {
          if (error instanceof EngineWasmTrappedError) {
            await this.handleEngineTrap(error, openState);
          } else {
            this.syncRunner.reportError(error);
          }
        }
      })
      .catch(() => {
        // Never poison the serialized worker queue with a rejected promise.
      });
    this.queue = next;
    return next;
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
