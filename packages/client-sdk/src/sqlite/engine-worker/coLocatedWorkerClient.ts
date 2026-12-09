import type {
  CoLocatedCommandResult,
  CoLocatedDomainCommand,
  CoLocatedEngineOpenOptions,
  CoLocatedWorkerRequest,
  CoLocatedWorkerResponse,
  CoLocatedWorkerResultPayload,
} from "./protocol";

/** Minimal Dedicated Worker interface owned by the single leader tab. */
export interface CoLocatedDedicatedWorker {
  addEventListener(
    type: "message" | "error",
    listener: (event: Event) => void,
  ): void;
  removeEventListener?(
    type: "message" | "error",
    listener: (event: Event) => void,
  ): void;
  postMessage(message: CoLocatedWorkerRequest): void;
  terminate(): void;
}

interface PendingWorkerRpc {
  readonly resolve: (payload: CoLocatedWorkerResultPayload) => void;
  readonly reject: (error: Error) => void;
  readonly timeoutId: ReturnType<typeof setTimeout>;
}

function isWorkerResponse(value: unknown): value is CoLocatedWorkerResponse {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  return (
    typeof Reflect.get(value, "id") === "number" &&
    typeof Reflect.get(value, "ok") === "boolean"
  );
}

function toWorkerRequest(
  id: number,
  command: CoLocatedDomainCommand,
): CoLocatedWorkerRequest {
  switch (command.method) {
    case "ensureSchema":
      return { id, method: "ensureSchema" };
    case "upsertCheckpoints":
      return { entries: command.entries, id, method: "upsertCheckpoints" };
    case "querySnapshot":
      return {
        id,
        ...(command.keyPrefix !== undefined
          ? { keyPrefix: command.keyPrefix }
          : {}),
        method: "querySnapshot",
      };
    case "deleteCheckpoint":
      return { id, key: command.key, method: "deleteCheckpoint" };
  }
}

/**
 * RPC client wrapping the leader tab's single Dedicated Worker lifecycle
 * (`open` -> `ensureSchema` boot, coarse domain commands, `delete`, and
 * graceful `close` before `terminate`).
 */
export class CoLocatedWorkerClient {
  private readonly pending = new Map<number, PendingWorkerRpc>();
  private nextRequestId = 1;
  private worker: CoLocatedDedicatedWorker | null = null;
  private readyPromise: Promise<void> | null = null;
  private ready = false;

  constructor(
    private readonly openOptions: CoLocatedEngineOpenOptions,
    private readonly createWorker: () => CoLocatedDedicatedWorker,
    private readonly commandTimeoutMs: number,
    private readonly onCrash: (reason: string) => void,
  ) {}

  isReady(): boolean {
    return this.ready;
  }

  hasWorker(): boolean {
    return this.worker !== null;
  }

  start(onBooted: (result: CoLocatedCommandResult) => void): void {
    const instance = this.createWorker();
    this.worker = instance;
    this.ready = false;

    instance.addEventListener("message", (event) => {
      this.handleWorkerMessage(event);
    });
    instance.addEventListener("error", (event) => {
      const message =
        event instanceof ErrorEvent && event.message
          ? event.message
          : "Co-located engine Dedicated Worker crashed.";
      this.onCrash(message);
    });

    const boot = this.boot(onBooted).catch((error: unknown) => {
      const reason =
        error instanceof Error && error.message.length > 0
          ? error.message
          : String(error);
      this.onCrash(reason);
      throw error;
    });
    boot.catch(() => {});
    this.readyPromise = boot;
  }

  async runCommand(
    command: CoLocatedDomainCommand,
  ): Promise<CoLocatedCommandResult> {
    if (!this.readyPromise) {
      throw new Error("Leader engine worker is not initialized.");
    }
    await this.readyPromise;
    if (!this.worker) {
      throw new Error("Leader engine worker is no longer running.");
    }
    const payload = await this.send(
      toWorkerRequest(this.nextRequestId++, command),
    );
    if (payload.kind !== "command") {
      throw new Error(
        `Unexpected worker response kind for ${command.method}: ${payload.kind}`,
      );
    }
    return payload.result;
  }

  async deleteDatabase(): Promise<void> {
    if (!this.worker) {
      return;
    }
    if (this.readyPromise) {
      await this.readyPromise.catch(() => {});
    }
    if (this.worker) {
      await this.send({ id: this.nextRequestId++, method: "delete" });
    }
  }

  stop(terminateOnly: boolean): Promise<void> {
    const activeWorker = this.worker;
    this.worker = null;
    this.ready = false;
    this.readyPromise = null;
    if (!activeWorker) {
      return Promise.resolve();
    }
    if (terminateOnly) {
      this.clearPending("Leader engine worker stopped.");
      activeWorker.terminate();
      return Promise.resolve();
    }
    return this.gracefulClose(activeWorker);
  }

  private async boot(
    onBooted: (result: CoLocatedCommandResult) => void,
  ): Promise<void> {
    const openPayload = await this.send({
      id: this.nextRequestId++,
      method: "open",
      options: this.openOptions,
    });
    if (openPayload.kind !== "opened") {
      throw new Error("Engine worker failed to confirm open.");
    }
    const schemaPayload = await this.send({
      id: this.nextRequestId++,
      method: "ensureSchema",
    });
    if (schemaPayload.kind !== "command") {
      throw new Error("Engine worker failed to ensure schema.");
    }
    this.ready = true;
    onBooted(schemaPayload.result);
  }

  private send(
    request: CoLocatedWorkerRequest,
  ): Promise<CoLocatedWorkerResultPayload> {
    const target = this.worker;
    if (!target) {
      return Promise.reject(
        new Error("Leader engine worker is not currently running."),
      );
    }
    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.pending.delete(request.id);
        reject(
          new Error(
            `Co-located engine worker request ${request.method} timed out.`,
          ),
        );
      }, this.commandTimeoutMs);
      this.pending.set(request.id, { reject, resolve, timeoutId });
      target.postMessage(request);
    });
  }

  private gracefulClose(activeWorker: CoLocatedDedicatedWorker): Promise<void> {
    const closeId = this.nextRequestId++;
    return new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timeoutId);
        activeWorker.terminate();
        resolve();
      };
      const timeoutId = setTimeout(() => {
        this.pending.delete(closeId);
        this.clearPending("Leader engine worker closed.");
        activeWorker.terminate();
        resolve();
      }, 2_000);
      this.pending.set(closeId, {
        reject: finish,
        resolve: finish,
        timeoutId,
      });
      activeWorker.postMessage({ id: closeId, method: "close" });
    });
  }

  private handleWorkerMessage(event: Event): void {
    if (!(event instanceof MessageEvent) || !isWorkerResponse(event.data)) {
      return;
    }
    const rpc = this.pending.get(event.data.id);
    if (!rpc) {
      return;
    }
    this.pending.delete(event.data.id);
    clearTimeout(rpc.timeoutId);
    if (event.data.ok) {
      rpc.resolve(event.data.payload);
    } else {
      rpc.reject(new Error(event.data.error));
    }
  }

  private clearPending(reason: string): void {
    for (const [id, rpc] of this.pending) {
      clearTimeout(rpc.timeoutId);
      rpc.reject(new Error(reason));
      this.pending.delete(id);
    }
  }
}
