import {
  type CoLocatedRustWorkerCommandRunner,
  CoLocatedRustWorkerRequestTimeout,
  createCoLocatedRustWorkerCommandRunner,
  wipeRawProtoResponse,
} from "./coLocatedRustWorkerCommandRunner";
import {
  type CoLocatedRustDedicatedWorker,
  type CoLocatedRustWorkerRequest,
  type CoLocatedRustWorkerResponse,
  type CoLocatedRustWorkerResultPayload,
  describeBrokenWorker,
  isCoLocatedRustWorkerResponse,
  transferableBuffer,
  zeroFrame,
} from "./coLocatedRustWorkerProtocol";
import { EngineLostError } from "./engineLostError";
import { EngineWorkerLoader } from "./engineWorkerLoader";
import {
  type CoLocatedEngineOpenOptions,
  stripBlobKeyFromOpenOptions,
} from "./protocol";
import type {
  CoLocatedRustEngineCommand,
  CoLocatedRustWorkerPushHandlers,
} from "./protocol/coLocatedRustCommandTypes";
import {
  type CoLocatedRustEnginePushEvent,
  type CoLocatedRustEngineResultPayload,
  isCoLocatedRustEnginePushEvent,
} from "./protocol/coLocatedRustEngineProtocol";
import { bulkRustCommandTimeoutMs } from "./rustCommandTimeout";

export type { CoLocatedRustDedicatedWorker } from "./coLocatedRustWorkerProtocol";
export type {
  CoLocatedRustEngineCommand,
  CoLocatedRustWorkerPushHandlers,
} from "./protocol/coLocatedRustCommandTypes";

export type CoLocatedRustWorkerClientStatus =
  "idle" | "loading" | "opening" | "ready" | "deleting" | "stopping";

interface ActiveWorkerBinding {
  readonly worker: CoLocatedRustDedicatedWorker;
  readonly generation: number;
  /** Encodes this worker's commands and decodes its answers, in the tab. */
  readonly commands: CoLocatedRustWorkerCommandRunner;
  readonly messageListener: (event: MessageEvent<unknown>) => void;
  readonly errorListener: (event: Event) => void;
}

type WorkerClientState =
  | { readonly status: "idle" }
  | { readonly status: "loading"; readonly loader: EngineWorkerLoader }
  | ({ readonly status: "opening" } & ActiveWorkerBinding)
  | ({ readonly status: "ready" } & ActiveWorkerBinding)
  | ({ readonly status: "deleting" } & ActiveWorkerBinding)
  | ({
      readonly status: "stopping";
      readonly stopPromise: Promise<void>;
    } & ActiveWorkerBinding);

interface PendingWorkerRequest {
  readonly resolve: (payload: CoLocatedRustWorkerResultPayload) => void;
  readonly reject: (error: Error) => void;
  readonly onTrapped?: ((error: string) => void) | undefined;
  readonly timeoutId: ReturnType<typeof setTimeout>;
}

/**
 * Owns the active Dedicated Worker running `tearleads-engine-wasm` +
 * `sqlite3.wasm` (`opfs-sahpool` + ChaCha20) + synchronous OPFS blob pack
 * inside the leader tab.
 */
export class CoLocatedRustWorkerClient {
  private readonly sanitizedOpenOptions: CoLocatedEngineOpenOptions;
  private blobKeyCopy: Uint8Array | null;
  private state: WorkerClientState = { status: "idle" };
  private nextGeneration = 1;
  private nextRequestId = 1;
  private readonly pending = new Map<number, PendingWorkerRequest>();

  constructor(
    openOptions: CoLocatedEngineOpenOptions,
    private readonly createWorker: () => CoLocatedRustDedicatedWorker,
    private readonly commandTimeoutMs: number,
    private readonly onFailure: (reason: string) => void,
    private readonly pushHandlers: CoLocatedRustWorkerPushHandlers,
    private readonly openTimeoutMs: number = commandTimeoutMs,
  ) {
    const sanitized = stripBlobKeyFromOpenOptions(openOptions);
    // The tab stamps the peer seed into the frames it encodes and the worker
    // into the sync credentials it installs, so both must hold the same one.
    // An in-memory database may be opened without a seed; give it one here.
    this.sanitizedOpenOptions =
      sanitized.persistence === "memory" && !sanitized.runtimePeerSeed
        ? { ...sanitized, runtimePeerSeed: crypto.randomUUID() }
        : sanitized;
    this.blobKeyCopy = openOptions.blobKey ? openOptions.blobKey.slice() : null;
  }

  clearSecrets(): void {
    this.blobKeyCopy?.fill(0);
    this.blobKeyCopy = null;
  }

  getStatus(): CoLocatedRustWorkerClientStatus {
    return this.state.status;
  }

  isReady(): boolean {
    return this.state.status === "ready";
  }

  hasWorker(): boolean {
    return this.state.status !== "idle";
  }

  /**
   * Starts a worker, in place of the one there may be. `onLoaded` runs once its
   * script does, `onReady` once its database is open.
   */
  start(onReady: () => void, onLoaded?: () => void): void {
    this.teardown("Co-located Rust engine worker restarted.");
    const loader = new EngineWorkerLoader(
      this.createWorker,
      this.openTimeoutMs,
      (worker) => {
        this.open(worker, onReady);
        onLoaded?.();
      },
      this.onFailure,
    );
    this.state = { loader, status: "loading" };
    loader.request();
  }

  /** Asks for the worker once more if its script does not run yet. */
  requestAgain(): void {
    if (this.state.status === "loading") this.state.loader.request();
  }

  private open(worker: CoLocatedRustDedicatedWorker, onReady: () => void) {
    const generation = this.nextGeneration;
    this.nextGeneration += 1;

    const messageListener = (event: MessageEvent<unknown>) => {
      if (
        this.state.status === "idle" ||
        this.state.status === "loading" ||
        this.state.generation !== generation
      ) {
        // An answer from a worker this client has let go of.
        wipeRawProtoResponse(event.data);
        return;
      }
      if (isCoLocatedRustEnginePushEvent(event.data)) {
        this.handlePushEvent(event.data);
        return;
      }
      if (!isCoLocatedRustWorkerResponse(event.data)) {
        return;
      }
      this.handleWorkerResponse(event.data);
    };

    const errorListener = (event: Event) => {
      if (
        !this.isActiveForFailure(this.state) ||
        this.state.generation !== generation
      ) {
        return;
      }
      this.onFailure(describeBrokenWorker(event));
    };

    const commands = createCoLocatedRustWorkerCommandRunner({
      runtimePeerSeed: this.sanitizedOpenOptions.runtimePeerSeed,
      send: (request, isBulk, onTrapped) => {
        if (
          (this.state.status !== "opening" && this.state.status !== "ready") ||
          this.state.generation !== generation
        ) {
          return Promise.reject(
            new EngineLostError("Co-located Rust engine worker is not ready."),
          );
        }
        const id = this.nextRequestId;
        this.nextRequestId += 1;
        return this.sendRequest(
          worker,
          { ...request, id },
          isBulk
            ? bulkRustCommandTimeoutMs(this.commandTimeoutMs)
            : this.commandTimeoutMs,
          onTrapped,
        );
      },
    });
    this.state = {
      commands,
      errorListener,
      generation,
      messageListener,
      status: "opening",
      worker,
    };
    worker.addEventListener("message", messageListener);
    worker.addEventListener("error", errorListener);

    void this.openAndMigrate(worker, generation, commands, onReady);
  }

  runCommand(
    command: CoLocatedRustEngineCommand,
    onTrapped?: (error: string) => void,
  ): Promise<CoLocatedRustEngineResultPayload> {
    if (this.state.status !== "ready") {
      return Promise.reject(
        new EngineLostError("Co-located Rust engine worker is not ready."),
      );
    }
    return this.state.commands.run(command, onTrapped);
  }

  async deleteDatabase(): Promise<void> {
    if (this.state.status === "loading") await this.state.loader.whenLoaded();
    if (this.state.status !== "opening" && this.state.status !== "ready") {
      throw new Error("Co-located Rust engine worker is not active.");
    }
    // Transition out of `opening` before sending `delete` so an in-flight
    // `openAndMigrate` skips `migrateSchema` once `open` settles.
    const binding: ActiveWorkerBinding = {
      commands: this.state.commands,
      errorListener: this.state.errorListener,
      generation: this.state.generation,
      messageListener: this.state.messageListener,
      worker: this.state.worker,
    };
    this.state = { ...binding, status: "deleting" };
    const id = this.nextRequestId;
    this.nextRequestId += 1;
    try {
      await this.sendRequest(binding.worker, { id, method: "delete" });
    } catch (error: unknown) {
      if (
        this.state.status === "deleting" &&
        this.state.generation === binding.generation
      ) {
        this.teardownBinding(binding, describeBrokenWorker(error));
        this.onFailure(describeBrokenWorker(error));
      }
      throw error;
    }
  }

  stop(immediate: boolean): Promise<void> {
    // A worker that does not run yet has nothing to close.
    if (
      immediate ||
      this.state.status === "idle" ||
      this.state.status === "loading"
    ) {
      this.teardown("Co-located Rust engine worker stopped.");
      return Promise.resolve();
    }
    if (this.state.status === "stopping") return this.state.stopPromise;
    const binding: ActiveWorkerBinding = {
      commands: this.state.commands,
      errorListener: this.state.errorListener,
      generation: this.state.generation,
      messageListener: this.state.messageListener,
      worker: this.state.worker,
    };
    const stopPromise = this.performGracefulStop(binding);
    this.state = { ...binding, status: "stopping", stopPromise };
    return stopPromise;
  }

  private async performGracefulStop(
    binding: ActiveWorkerBinding,
  ): Promise<void> {
    try {
      const id = this.nextRequestId;
      this.nextRequestId += 1;
      await this.sendRequest(binding.worker, { id, method: "close" });
    } catch {
      // Worker termination below releases OPFS handles on close failure.
    } finally {
      if (
        this.state.status === "stopping" &&
        this.state.generation === binding.generation
      ) {
        this.teardownBinding(binding, "Co-located Rust engine worker stopped.");
      }
    }
  }

  private isActiveForFailure(
    state: WorkerClientState,
  ): state is Extract<
    WorkerClientState,
    { readonly status: "opening" | "ready" | "deleting" }
  > {
    return (
      state.status === "opening" ||
      state.status === "ready" ||
      state.status === "deleting"
    );
  }

  private isActiveForTrap(state: WorkerClientState): boolean {
    // Do not abort a pending `deleteDatabase()` on a trap from earlier queued
    // work: the worker intentionally supports deleting after a trap, whereas
    // terminating mid-delete rejects the delete and schedules a vault reopen.
    return state.status === "opening" || state.status === "ready";
  }

  private handleWorkerResponse(response: CoLocatedRustWorkerResponse): void {
    const pending = this.pending.get(response.id);
    if (pending) {
      clearTimeout(pending.timeoutId);
      this.pending.delete(response.id);
      if (response.ok) {
        pending.resolve(response.payload);
      } else {
        if (response.trapped === true) {
          pending.onTrapped?.(response.error);
        }
        pending.reject(new Error(response.error));
      }
    } else {
      // Nobody waits for this answer any more (the call timed out).
      wipeRawProtoResponse(response);
    }
    if (
      !response.ok &&
      response.trapped === true &&
      this.isActiveForTrap(this.state)
    ) {
      this.onFailure(response.error);
    }
  }

  private handlePushEvent(event: CoLocatedRustEnginePushEvent): void {
    if (event.event === "engineTrapped") {
      if (this.isActiveForTrap(this.state)) {
        this.onFailure(event.message);
      }
      return;
    }
    try {
      if (event.event === "httpMetric") {
        this.pushHandlers.onHttpMetric?.(event.metric);
      } else if (event.event === "invalidateSlices") {
        this.pushHandlers.onInvalidateSlices?.(event.sliceKeys);
      } else if (event.event === "paymentRequired") {
        this.pushHandlers.onPaymentRequired?.(event.organizationId);
      } else if (event.event === "syncStatus") {
        this.pushHandlers.onSyncStatus?.(event.status);
      } else if (event.event === "syncError") {
        this.pushHandlers.onSyncError?.(event.message);
      } else if (event.event === "syncTrace") {
        this.pushHandlers.onSyncTrace?.(event.message);
      }
    } catch {
      // Host listener errors must not disrupt worker message processing.
    }
  }

  private isOpeningGeneration(generation: number): boolean {
    return (
      this.state.status === "opening" && this.state.generation === generation
    );
  }

  private async openAndMigrate(
    worker: CoLocatedRustDedicatedWorker,
    generation: number,
    commands: CoLocatedRustWorkerCommandRunner,
    onReady: () => void,
  ): Promise<void> {
    try {
      const openId = this.nextRequestId;
      this.nextRequestId += 1;
      const openPayloadOptions: CoLocatedEngineOpenOptions = this.blobKeyCopy
        ? { ...this.sanitizedOpenOptions, blobKey: this.blobKeyCopy.slice() }
        : this.sanitizedOpenOptions;
      await this.sendRequest(
        worker,
        { id: openId, method: "open", options: openPayloadOptions },
        this.openTimeoutMs,
      );
      if (!this.isOpeningGeneration(generation)) {
        return;
      }
      await commands.run({ method: "migrateSchema" });
      if (
        this.state.status !== "opening" ||
        this.state.generation !== generation
      ) {
        return;
      }
      this.state = {
        commands: this.state.commands,
        errorListener: this.state.errorListener,
        generation: this.state.generation,
        messageListener: this.state.messageListener,
        status: "ready",
        worker: this.state.worker,
      };
      onReady();
    } catch (error: unknown) {
      if (!this.isOpeningGeneration(generation)) {
        return;
      }
      this.onFailure(describeBrokenWorker(error));
    }
  }

  private sendRequest(
    worker: CoLocatedRustDedicatedWorker,
    request: CoLocatedRustWorkerRequest,
    timeoutMs = this.commandTimeoutMs,
    onTrapped?: (error: string) => void,
  ): Promise<CoLocatedRustWorkerResultPayload> {
    return new Promise<CoLocatedRustWorkerResultPayload>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.pending.delete(request.id);
        reject(
          new CoLocatedRustWorkerRequestTimeout(request.method, timeoutMs),
        );
      }, timeoutMs);

      this.pending.set(request.id, { onTrapped, reject, resolve, timeoutId });
      const frame = request.method === "rawProto" ? request.bytes : undefined;
      try {
        const transfer = transferableBuffer(
          request.method === "open" ? request.options.blobKey : frame,
        );
        if (transfer.length > 0) {
          worker.postMessage(request, transfer);
        } else {
          worker.postMessage(request);
        }
      } catch (error: unknown) {
        clearTimeout(timeoutId);
        this.pending.delete(request.id);
        reject(new Error(describeBrokenWorker(error)));
      } finally {
        // A transferred frame is already gone from this thread; one that was
        // copied, or never posted, is zeroed here.
        zeroFrame(frame);
      }
    });
  }

  private teardown(reason: string): void {
    if (this.state.status === "loading") {
      const { loader } = this.state;
      this.state = { status: "idle" };
      loader.cancel(reason);
    } else if (this.state.status !== "idle") {
      this.teardownBinding(this.state, reason);
    }
  }

  private teardownBinding(binding: ActiveWorkerBinding, reason: string): void {
    if (
      this.state.status !== "idle" &&
      this.state.status !== "loading" &&
      this.state.generation === binding.generation
    ) {
      this.state = { status: "idle" };
    }
    binding.worker.removeEventListener("message", binding.messageListener);
    binding.worker.removeEventListener("error", binding.errorListener);
    binding.worker.terminate();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeoutId);
      pending.reject(new EngineLostError(reason));
    }
    this.pending.clear();
  }
}
