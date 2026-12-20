import type {
  CoLocatedRustEngineCommand,
  CoLocatedRustWorkerPushHandlers,
} from "./coLocatedRustCommandTypes";
import {
  type CoLocatedRustEnginePushEvent,
  type CoLocatedRustEngineResultPayload,
  isCoLocatedRustEnginePushEvent,
} from "./coLocatedRustEngineProtocol";
import {
  type CoLocatedRustWorkerCommandRunner,
  CoLocatedRustWorkerRequestTimeout,
  createCoLocatedRustWorkerCommandRunner,
  wipeRawProtoResponse,
} from "./coLocatedRustWorkerCommandRunner";
import {
  type CoLocatedRustWorkerRequest,
  type CoLocatedRustWorkerResultPayload,
  isCoLocatedRustWorkerResponse,
  zeroFrame,
} from "./coLocatedRustWorkerProtocol";
import { EngineLostError } from "./engineLostError";
import {
  type CoLocatedEngineOpenOptions,
  stripBlobKeyFromOpenOptions,
} from "./protocol";

export type {
  CoLocatedRustEngineCommand,
  CoLocatedRustWorkerPushHandlers,
} from "./coLocatedRustCommandTypes";

/** Minimal Dedicated Worker surface for the co-located Rust engine worker. */
export interface CoLocatedRustDedicatedWorker {
  postMessage(
    message: CoLocatedRustWorkerRequest,
    transfer?: Transferable[],
  ): void;
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ): void;
  addEventListener(type: "error", listener: (event: Event) => void): void;
  removeEventListener(
    type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ): void;
  removeEventListener(type: "error", listener: (event: Event) => void): void;
  terminate(): void;
}

export type CoLocatedRustWorkerClientStatus =
  | "idle"
  | "opening"
  | "ready"
  | "deleting"
  | "stopping";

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
  readonly timeoutId: ReturnType<typeof setTimeout>;
}

/** The whole buffer of `bytes`, when posting can move it instead of copying. */
function transferableBuffer(bytes: Uint8Array | undefined): Transferable[] {
  return bytes !== undefined &&
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
    ? [bytes.buffer]
    : [];
}

function describeError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return String(error);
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

  start(onReady: () => void): void {
    if (this.state.status !== "idle") {
      this.teardownBinding(
        this.state,
        "Co-located Rust engine worker restarted.",
      );
    }
    const worker = this.createWorker();
    const generation = this.nextGeneration;
    this.nextGeneration += 1;

    const messageListener = (event: MessageEvent<unknown>) => {
      if (
        this.state.status === "idle" ||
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
      const pending = this.pending.get(event.data.id);
      if (!pending) {
        // Nobody waits for this answer any more (the call timed out).
        wipeRawProtoResponse(event.data);
        return;
      }
      clearTimeout(pending.timeoutId);
      this.pending.delete(event.data.id);
      if (event.data.ok) {
        pending.resolve(event.data.payload);
      } else {
        pending.reject(new Error(event.data.error));
      }
    };

    const errorListener = (event: Event) => {
      if (
        (this.state.status !== "opening" &&
          this.state.status !== "ready" &&
          this.state.status !== "deleting") ||
        this.state.generation !== generation
      ) {
        return;
      }
      const message =
        typeof Reflect.get(event, "message") === "string"
          ? String(Reflect.get(event, "message"))
          : "Co-located Rust engine worker crashed.";
      this.onFailure(message);
    };

    const commands = createCoLocatedRustWorkerCommandRunner({
      runtimePeerSeed: this.sanitizedOpenOptions.runtimePeerSeed,
      send: (request) => {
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
        return this.sendRequest(worker, { ...request, id });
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
  ): Promise<CoLocatedRustEngineResultPayload> {
    if (this.state.status !== "ready") {
      return Promise.reject(
        new EngineLostError("Co-located Rust engine worker is not ready."),
      );
    }
    return this.state.commands.run(command);
  }

  async deleteDatabase(): Promise<void> {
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
        this.teardownBinding(binding, describeError(error));
        this.onFailure(describeError(error));
      }
      throw error;
    }
  }

  stop(immediate: boolean): Promise<void> {
    if (this.state.status === "idle") {
      return Promise.resolve();
    }
    if (this.state.status === "stopping") {
      if (immediate) {
        this.teardownBinding(
          this.state,
          "Co-located Rust engine worker stopped.",
        );
        return Promise.resolve();
      }
      return this.state.stopPromise;
    }
    const binding: ActiveWorkerBinding = {
      commands: this.state.commands,
      errorListener: this.state.errorListener,
      generation: this.state.generation,
      messageListener: this.state.messageListener,
      worker: this.state.worker,
    };
    if (immediate) {
      this.teardownBinding(binding, "Co-located Rust engine worker stopped.");
      return Promise.resolve();
    }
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

  private handlePushEvent(event: CoLocatedRustEnginePushEvent): void {
    try {
      if (event.event === "httpMetric") {
        this.pushHandlers.onHttpMetric?.(event.metric);
      } else if (event.event === "invalidateSlices") {
        this.pushHandlers.onInvalidateSlices?.(event.sliceKeys);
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
      await this.sendRequest(worker, {
        id: openId,
        method: "open",
        options: openPayloadOptions,
      });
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
      this.onFailure(describeError(error));
    }
  }

  private sendRequest(
    worker: CoLocatedRustDedicatedWorker,
    request: CoLocatedRustWorkerRequest,
  ): Promise<CoLocatedRustWorkerResultPayload> {
    const timeoutMs =
      request.method === "open" ? this.openTimeoutMs : this.commandTimeoutMs;
    return new Promise<CoLocatedRustWorkerResultPayload>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.pending.delete(request.id);
        reject(
          new CoLocatedRustWorkerRequestTimeout(request.method, timeoutMs),
        );
      }, timeoutMs);

      this.pending.set(request.id, { reject, resolve, timeoutId });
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
        reject(new Error(describeError(error)));
      } finally {
        // A transferred frame is already gone from this thread; one that was
        // copied, or never posted, is zeroed here.
        zeroFrame(frame);
      }
    });
  }

  private teardownBinding(binding: ActiveWorkerBinding, reason: string): void {
    if (
      this.state.status !== "idle" &&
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
