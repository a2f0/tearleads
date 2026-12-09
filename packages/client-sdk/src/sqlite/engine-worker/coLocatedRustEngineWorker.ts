import {
  createEngineWasmHost,
  type EngineWasmBlobStore,
  type EngineWasmHost,
  type EngineWasmSqliteDatabase,
} from "@tearleads/core/engine-wasm";
import type { CoLocatedDatabaseBackend } from "./coLocatedEngineWorker";
import {
  type CoLocatedRustEngineCommandRequest,
  dispatchRustEngineCommand,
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
   * until `delete` purges it; pass a factory function when serving multiple
   * scopes on one worker host.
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
  /** Device/runtime-local secret CRDT peer seed (forwarded to `createEngineWasmHost`). */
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
        const malformedId = extractMalformedRequestId(event.data);
        if (malformedId !== null) {
          scope.postMessage({
            error: "Invalid co-located Rust engine request payload.",
            id: malformedId,
            ok: false,
          });
        }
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

  private validateBlobsPolicy(openOptions: CoLocatedEngineOpenOptions): void {
    if (
      this.options.blobs === undefined &&
      openOptions.persistence !== "memory"
    ) {
      throw new Error(
        'Persistent opens require an explicit persistent blobs store or factory (omit blobs only with persistence: "memory").',
      );
    }
    if (
      this.options.blobs !== undefined &&
      typeof this.options.blobs !== "function" &&
      this.staticBlobsScopeKey !== null &&
      this.staticBlobsScopeKey !== openOptions.scopeKey
    ) {
      throw new Error(
        "A static EngineWasmBlobStore instance cannot be shared across different scopeKeys; pass a blobs factory function instead.",
      );
    }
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
    this.validateBlobsPolicy(openOptions);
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
        ...(this.options.runtimePeerSeed !== undefined
          ? { runtimePeerSeed: this.options.runtimePeerSeed }
          : {}),
        wasmModule,
      });
      const version = engine.version();
      this.workerState = transitionCoLocatedRustEngineWorkerState(
        this.workerState,
        {
          db,
          engine,
          openOptions,
          ownedBlobs,
          scopeKey: openOptions.scopeKey,
          type: "OPENED",
        },
      );
      if (
        this.options.blobs !== undefined &&
        typeof this.options.blobs !== "function"
      ) {
        this.staticBlobsScopeKey = openOptions.scopeKey;
      }
      return { kind: "opened", version };
    } catch (error) {
      engine?.dispose();
      ownedBlobs?.clear();
      await this.closeDbBestEffort(db);
      throw error;
    }
  }

  private async deleteFailedDatabase(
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

  private async teardown(
    mode: "close" | "delete",
  ): Promise<CoLocatedRustEngineResultPayload> {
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
    if (mode === "delete") {
      if (previous.status === "open") {
        await this.options.backend.delete(previous.db);
      } else if (previous.status === "failed") {
        await this.deleteFailedDatabase(previous.openOptions);
      } else {
        await this.options.backend.delete(null);
      }
      if (previous.status === "open" || previous.status === "failed") {
        if (this.options.deleteBlobs) {
          await this.options.deleteBlobs(previous.scopeKey);
        }
        if (this.staticBlobsScopeKey === previous.scopeKey) {
          this.staticBlobsScopeKey = null;
        }
      }
      return { kind: "deleted" };
    }
    await this.options.backend.close(
      previous.status === "open" ? previous.db : null,
    );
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
            reason: describeError(error),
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
