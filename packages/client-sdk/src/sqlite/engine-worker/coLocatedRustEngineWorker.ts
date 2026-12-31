import {
  EngineWasmTrappedError,
  type EngineWasmWorkerHost,
} from "@tearleads/core/engine-wasm";
import { answerWithoutDatabase } from "./coLocatedRustDatabaseFreeCalls";
import {
  buildDeletedTransition,
  closeBlobsBestEffort,
  closeDatabaseBestEffort,
  createWorkerEngineHost,
  deleteReopenedDatabase,
  purgeExternalBlobStore,
  resolveDeleteTargetOptions,
  resolveWorkerBlobEncryptionKey,
  resolveWorkerBlobStore,
  validateWorkerOpenPolicy,
} from "./coLocatedRustEngineDispatch";
import {
  type ClearableEngineBlobStore,
  type ClosableEngineBlobStore,
  type CoLocatedRustEngineWorkerState,
  INITIAL_CO_LOCATED_RUST_ENGINE_WORKER_STATE,
  transitionCoLocatedRustEngineWorkerState,
} from "./coLocatedRustEngineWorkerMachine";
import { CoLocatedRustSyncEffectRunner } from "./coLocatedRustSyncRunner";
import {
  type CoLocatedRustRawProtoRequest,
  type CoLocatedRustWorkerMessage,
  type CoLocatedRustWorkerRequest,
  type CoLocatedRustWorkerResponse,
  type CoLocatedRustWorkerResultPayload,
  extractMalformedWorkerRequestId,
  isCoLocatedRustWorkerRequest,
  zeroFrame,
} from "./coLocatedRustWorkerProtocol";
import { dispatchAsyncSyncCommand } from "./dispatch/coLocatedRustAsyncSyncDispatch";
import {
  type CoLocatedEngineOpenOptions,
  type CoLocatedSqliteDatabase,
  stripBlobKeyFromOpenOptions,
} from "./protocol";
import {
  admitRawProtoFrame,
  applyRawProtoAnswer,
  kickWorkerSync,
  wipeRefusedFrame,
} from "./protocol/coLocatedRustWorkerFrames";
import {
  describeWorkerError,
  postWorkerResponseSafely,
} from "./protocol/coLocatedRustWorkerResponses";
import type {
  CoLocatedRustEngineWorkerHost,
  CoLocatedRustEngineWorkerScope,
  CreateCoLocatedRustEngineWorkerHostOptions,
} from "./protocol/coLocatedRustWorkerTypes";

export {
  adaptCoLocatedSqliteDatabase,
  createInMemoryEngineBlobStore,
} from "./coLocatedRustEngineDispatch";
export type {
  CoLocatedSyncNetworkOptions,
  CoLocatedSyncWebSocketLike,
} from "./coLocatedRustSyncRunner";
export type {
  CoLocatedRustEngineWorkerHost,
  CoLocatedRustEngineWorkerScope,
  CreateCoLocatedRustEngineWorkerHostOptions,
} from "./protocol/coLocatedRustWorkerTypes";

type OpenWorkerState = Extract<
  CoLocatedRustEngineWorkerState,
  { status: "open" }
>;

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
  private attachedPost: ((message: CoLocatedRustWorkerMessage) => void) | null =
    null;
  private trappedOpenError: EngineWasmTrappedError | null = null;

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
    request: CoLocatedRustWorkerRequest,
  ): Promise<CoLocatedRustWorkerResponse> {
    const { promise, resolve } =
      Promise.withResolvers<CoLocatedRustWorkerResponse>();
    this.queue = this.queue.then(async () => {
      this.trappedOpenError = null;
      try {
        resolve({
          id: request.id,
          ok: true,
          payload: await this.handleRequest(request),
        });
      } catch (error: unknown) {
        const trapped = this.trappedOpenError === error;
        this.trappedOpenError = null;
        resolve({
          error: describeWorkerError(error),
          id: request.id,
          ok: false,
          ...(trapped ? { trapped: true as const } : {}),
        });
      } finally {
        if (request.method === "rawProto") zeroFrame(request.bytes);
      }
    });
    return promise;
  }

  attach(scope: CoLocatedRustEngineWorkerScope): () => void {
    const post = scope.postMessage.bind(scope);
    this.attachedPost = post;
    const listener = (event: MessageEvent<unknown>) => {
      if (!isCoLocatedRustWorkerRequest(event.data)) {
        wipeRefusedFrame(event.data);
        const malformedId = extractMalformedWorkerRequestId(event.data);
        if (malformedId !== null) {
          postWorkerResponseSafely(post, {
            error: "Invalid co-located Rust engine request payload.",
            id: malformedId,
            ok: false,
          });
        }
        return;
      }
      const request = event.data;
      void this.dispatch(request)
        .then((response) => postWorkerResponseSafely(post, response))
        .finally(() => {
          if (request.method === "open" || request.method === "delete") {
            request.options?.blobKey?.fill(0);
          }
        });
    };
    scope.addEventListener("message", listener);
    post({ event: "workerStarted" });
    return () => {
      if (this.attachedPost === post) this.attachedPost = null;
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
    if (this.compiledModule) return this.compiledModule;
    const raw =
      typeof this.options.wasmModule === "function"
        ? await this.options.wasmModule()
        : this.options.wasmModule;
    this.compiledModule =
      raw instanceof WebAssembly.Module ? raw : await WebAssembly.compile(raw);
    return this.compiledModule;
  }

  private async teardownOpenBeforeReopen(generation: number): Promise<void> {
    if (this.workerState.status !== "open") return;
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
  ): Promise<CoLocatedRustWorkerResultPayload> {
    const sanitizedOptions = stripBlobKeyFromOpenOptions(openOptions);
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
    let engine: EngineWasmWorkerHost | null = null;
    let derivedBlobKey: Uint8Array | null = null;
    try {
      const [wasmResult, dbResult] = await Promise.allSettled([
        this.resolveWasmModule(),
        this.options.backend.open(openOptions),
      ]);
      if (dbResult.status === "fulfilled") db = dbResult.value;
      if (wasmResult.status === "rejected") throw wasmResult.reason;
      if (dbResult.status === "rejected") throw dbResult.reason;
      const wasmModule = wasmResult.value;
      const openedDb = dbResult.value;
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
      engine = createWorkerEngineHost(this.options, {
        blobs: resolvedBlobs.blobs,
        db: openedDb,
        defaultRuntimePeerSeed: this.defaultRuntimePeerSeed,
        derivedBlobKey,
        openOptions,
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
          db: openedDb,
          engine,
          openOptions: sanitizedOptions,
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
        { attemptedOptions: sanitizedOptions, type: "OPEN_FAILED" },
      );
      throw error;
    } finally {
      derivedBlobKey?.fill(0);
    }
  }

  private async closeDatabase(): Promise<CoLocatedRustWorkerResultPayload> {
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
  ): Promise<CoLocatedRustWorkerResultPayload> {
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
      await this.options.backend.delete(previous.db, targetOptions);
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
    request: CoLocatedRustWorkerRequest,
  ): Promise<CoLocatedRustWorkerResultPayload> {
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
      case "rawProto":
        return this.runRawProto(request);
      case "syncKick":
        return this.withOpenTrapHandling((openState) => {
          kickWorkerSync(openState.engine, this.syncRunner);
          return { kind: "syncKicked" };
        });
      default:
        return this.withOpenTrapHandling((openState) =>
          dispatchAsyncSyncCommand(
            openState.engine,
            request,
            this.syncRunner,
            () => this.workerState.status !== "open",
          ),
        );
    }
  }

  private async withOpenTrapHandling<T>(
    run: (openState: OpenWorkerState) => Promise<T> | T,
  ): Promise<T> {
    if (this.workerState.status !== "open") {
      throw new Error(
        `Co-located Rust engine worker is not open (status: ${this.workerState.status}).`,
      );
    }
    const openState = this.workerState;
    try {
      return await run(openState);
    } catch (error: unknown) {
      if (error instanceof EngineWasmTrappedError) {
        this.trappedOpenError = error;
        await this.handleEngineTrap(error, openState, false);
      }
      throw error;
    }
  }

  private async handleEngineTrap(
    error: unknown,
    openState: OpenWorkerState,
    emitPushEvent: boolean,
  ): Promise<void> {
    const message = describeWorkerError(error);
    if (emitPushEvent) {
      this.attachedPost?.({ event: "engineTrapped", message });
    }
    this.openGeneration += 1;
    this.syncRunner.stop();
    openState.ownedBlobs?.clear();
    this.workerState = transitionCoLocatedRustEngineWorkerState(
      this.workerState,
      {
        openOptions: openState.openOptions,
        reason: message,
        scopeKey: openState.scopeKey,
        type: "ENGINE_FAILED",
      },
    );
    await closeBlobsBestEffort(openState.blobs);
    await closeDatabaseBestEffort(this.options.backend, openState.db);
  }

  /** Runs one encoded `RpcRequest` from the tab, by the rule of its method. */
  private async runRawProto(
    request: CoLocatedRustRawProtoRequest,
  ): Promise<CoLocatedRustWorkerResultPayload> {
    const rule = admitRawProtoFrame(
      request.bytes,
      this.options.allowLocalSeeding === true,
    );
    if (rule.kind === "withoutDatabase") {
      const generation = this.openGeneration;
      const wasm = await this.resolveWasmModule();
      this.assertNotStale(generation);
      return answerWithoutDatabase(wasm, this.options, request.bytes);
    }
    const bytes = await this.withOpenTrapHandling((state) =>
      state.engine.callRawProto(request.bytes),
    );
    applyRawProtoAnswer(rule, request, bytes, this.syncRunner);
    return { bytes, kind: "rawProto" };
  }

  private runSerializedSyncCallback(
    fn: (engine: EngineWasmWorkerHost) => unknown,
  ): Promise<void> {
    const next = this.queue
      .then(async () => {
        if (this.workerState.status !== "open") return;
        const openState = this.workerState;
        try {
          await fn(openState.engine);
        } catch (error: unknown) {
          if (error instanceof EngineWasmTrappedError) {
            await this.handleEngineTrap(error, openState, true);
          } else {
            this.syncRunner.reportError(error);
          }
        }
      })
      .catch(() => undefined);
    this.queue = next;
    return next;
  }
}

/** Creates the browser Dedicated Worker host for `tearleads-engine-wasm` + `sqlite3.wasm`. */
export function createCoLocatedRustEngineWorkerHost(
  options: CreateCoLocatedRustEngineWorkerHostOptions,
): CoLocatedRustEngineWorkerHost {
  return new CoLocatedRustEngineWorkerHostImpl(options);
}
