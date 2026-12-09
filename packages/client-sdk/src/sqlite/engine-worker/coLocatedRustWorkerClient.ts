import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import {
  type CoLocatedRustEnginePushEvent,
  type CoLocatedRustEngineRequest,
  type CoLocatedRustEngineResponse,
  type CoLocatedRustEngineResultPayload,
  isCoLocatedRustEnginePushEvent,
} from "./coLocatedRustEngineProtocol";
import { isPlainRecord, prop } from "./coLocatedRustEngineValidators";
import type { CoLocatedEngineOpenOptions } from "./protocol";

type OmitId<T> = T extends { readonly id: number } ? Omit<T, "id"> : never;

export type CoLocatedRustEngineCommand = OmitId<
  Exclude<
    CoLocatedRustEngineRequest,
    { readonly method: "open" | "close" | "delete" }
  >
>;

/** Minimal Dedicated Worker surface for the co-located Rust engine worker. */
export interface CoLocatedRustDedicatedWorker {
  postMessage(
    message: CoLocatedRustEngineRequest,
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

export interface CoLocatedRustWorkerPushHandlers {
  readonly onInvalidateSlices?: (sliceKeys: ReadonlyArray<string>) => void;
  readonly onSyncStatus?: (status: EngineWasmSyncStatus) => void;
  readonly onSyncError?: (message: string) => void;
}

interface PendingWorkerRequest {
  readonly resolve: (payload: CoLocatedRustEngineResultPayload) => void;
  readonly reject: (error: Error) => void;
  readonly timeoutId: ReturnType<typeof setTimeout>;
}

function isRustEngineResponse(
  data: unknown,
): data is CoLocatedRustEngineResponse {
  if (!isPlainRecord(data)) {
    return false;
  }
  const id = prop(data, "id");
  const ok = prop(data, "ok");
  if (typeof id !== "number" || typeof ok !== "boolean") {
    return false;
  }
  if (ok) {
    return isPlainRecord(prop(data, "payload"));
  }
  return typeof prop(data, "error") === "string";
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
  private worker: CoLocatedRustDedicatedWorker | null = null;
  private ready = false;
  private nextRequestId = 1;
  private readonly pending = new Map<number, PendingWorkerRequest>();
  private messageListener: ((event: MessageEvent<unknown>) => void) | null =
    null;
  private errorListener: ((event: Event) => void) | null = null;

  constructor(
    private readonly openOptions: CoLocatedEngineOpenOptions,
    private readonly createWorker: () => CoLocatedRustDedicatedWorker,
    private readonly commandTimeoutMs: number,
    private readonly onFailure: (reason: string) => void,
    private readonly pushHandlers: CoLocatedRustWorkerPushHandlers,
  ) {}

  isReady(): boolean {
    return this.ready && this.worker !== null;
  }

  hasWorker(): boolean {
    return this.worker !== null;
  }

  start(onReady: () => void): void {
    const worker = this.createWorker();
    this.worker = worker;
    this.ready = false;

    const messageListener = (event: MessageEvent<unknown>) => {
      if (worker !== this.worker) {
        return;
      }
      if (isCoLocatedRustEnginePushEvent(event.data)) {
        this.handlePushEvent(event.data);
        return;
      }
      if (!isRustEngineResponse(event.data)) {
        return;
      }
      const pending = this.pending.get(event.data.id);
      if (!pending) {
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
      if (worker !== this.worker) {
        return;
      }
      const message =
        typeof Reflect.get(event, "message") === "string"
          ? String(Reflect.get(event, "message"))
          : "Co-located Rust engine worker crashed.";
      this.onFailure(message);
    };

    this.messageListener = messageListener;
    this.errorListener = errorListener;
    worker.addEventListener("message", messageListener);
    worker.addEventListener("error", errorListener);

    void this.openAndMigrate(worker, onReady);
  }

  runCommand(
    command: CoLocatedRustEngineCommand,
  ): Promise<CoLocatedRustEngineResultPayload> {
    if (!this.worker || !this.ready) {
      return Promise.reject(
        new Error("Co-located Rust engine worker is not ready."),
      );
    }
    const id = this.nextRequestId;
    this.nextRequestId += 1;
    return this.sendRequest(this.worker, { ...command, id });
  }

  async deleteDatabase(): Promise<void> {
    if (!this.worker) {
      throw new Error("Co-located Rust engine worker is not active.");
    }
    const id = this.nextRequestId;
    this.nextRequestId += 1;
    await this.sendRequest(this.worker, { id, method: "delete" });
  }

  async stop(immediate: boolean): Promise<void> {
    const worker = this.worker;
    if (!worker) {
      return;
    }
    this.ready = false;
    if (!immediate) {
      try {
        const id = this.nextRequestId;
        this.nextRequestId += 1;
        await this.sendRequest(worker, { id, method: "close" });
      } catch {
        // Worker termination below releases OPFS handles on close failure.
      }
    }
    this.teardownWorker(worker, "Co-located Rust engine worker stopped.");
  }

  private handlePushEvent(event: CoLocatedRustEnginePushEvent): void {
    try {
      if (event.event === "invalidateSlices") {
        this.pushHandlers.onInvalidateSlices?.(event.sliceKeys);
      } else if (event.event === "syncStatus") {
        this.pushHandlers.onSyncStatus?.(event.status);
      } else if (event.event === "syncError") {
        this.pushHandlers.onSyncError?.(event.message);
      }
    } catch {
      // Host listener errors must not disrupt worker message processing.
    }
  }

  private async openAndMigrate(
    worker: CoLocatedRustDedicatedWorker,
    onReady: () => void,
  ): Promise<void> {
    try {
      const openId = this.nextRequestId;
      this.nextRequestId += 1;
      await this.sendRequest(worker, {
        id: openId,
        method: "open",
        options: this.openOptions,
      });
      if (this.worker !== worker) {
        return;
      }
      const migrateId = this.nextRequestId;
      this.nextRequestId += 1;
      await this.sendRequest(worker, {
        id: migrateId,
        method: "migrateSchema",
      });
      if (this.worker !== worker) {
        return;
      }
      this.ready = true;
      onReady();
    } catch (error: unknown) {
      if (this.worker !== worker) {
        return;
      }
      this.onFailure(describeError(error));
    }
  }

  private sendRequest(
    worker: CoLocatedRustDedicatedWorker,
    request: CoLocatedRustEngineRequest,
  ): Promise<CoLocatedRustEngineResultPayload> {
    return new Promise<CoLocatedRustEngineResultPayload>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.pending.delete(request.id);
        reject(
          new Error(
            `Co-located Rust engine command "${request.method}" timed out after ${this.commandTimeoutMs}ms.`,
          ),
        );
      }, this.commandTimeoutMs);

      this.pending.set(request.id, { reject, resolve, timeoutId });
      try {
        worker.postMessage(request);
      } catch (error: unknown) {
        clearTimeout(timeoutId);
        this.pending.delete(request.id);
        reject(new Error(describeError(error)));
      }
    });
  }

  private teardownWorker(
    worker: CoLocatedRustDedicatedWorker,
    reason: string,
  ): void {
    if (this.worker === worker) {
      this.worker = null;
      this.ready = false;
    }
    if (this.messageListener) {
      worker.removeEventListener("message", this.messageListener);
      this.messageListener = null;
    }
    if (this.errorListener) {
      worker.removeEventListener("error", this.errorListener);
      this.errorListener = null;
    }
    worker.terminate();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeoutId);
      pending.reject(new Error(reason));
    }
    this.pending.clear();
  }
}
