import {
  type CoLocatedCommandResult,
  type CoLocatedDedicatedWorker,
  type CoLocatedDomainCommand,
  type CoLocatedEngineOpenOptions,
  type CoLocatedWorkerRequest,
  type CoLocatedWorkerResponse,
  type CoLocatedWorkerResultPayload,
  isCommandResult,
} from "./protocol";

export type { CoLocatedDedicatedWorker } from "./protocol";

/** Explicit lifecycle state of the leader's Dedicated Worker connection. */
export type CoLocatedWorkerClientState =
  | { readonly status: "idle" }
  | {
      readonly status: "booting";
      readonly token: number;
      readonly worker: CoLocatedDedicatedWorker;
      readonly detachListeners: () => void;
      readonly readyPromise: Promise<void>;
    }
  | {
      readonly status: "ready";
      readonly token: number;
      readonly worker: CoLocatedDedicatedWorker;
      readonly detachListeners: () => void;
    }
  | { readonly status: "stopping"; readonly done: Promise<void> };

interface PendingWorkerRpc {
  readonly resolve: (payload: CoLocatedWorkerResultPayload) => void;
  readonly reject: (error: Error) => void;
  readonly timeoutId: ReturnType<typeof setTimeout>;
}

function isResultPayload(
  value: unknown,
): value is CoLocatedWorkerResultPayload {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const kind = Reflect.get(value, "kind");
  switch (kind) {
    case "opened":
      return typeof Reflect.get(value, "revision") === "number";
    case "command":
      return isCommandResult(Reflect.get(value, "result"));
    case "closed":
    case "deleted":
      return true;
    default:
      return false;
  }
}

function isWorkerResponse(value: unknown): value is CoLocatedWorkerResponse {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const id = Reflect.get(value, "id");
  const ok = Reflect.get(value, "ok");
  if (typeof id !== "number" || typeof ok !== "boolean") {
    return false;
  }
  return ok
    ? isResultPayload(Reflect.get(value, "payload"))
    : typeof Reflect.get(value, "error") === "string";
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

function describeError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}

/**
 * RPC client wrapping the leader tab's single Dedicated Worker lifecycle
 * (`idle -> booting -> ready -> stopping -> idle`) with a monotonic boot token
 * so an in-flight boot can never publish readiness after `stop()`.
 */
export class CoLocatedWorkerClient {
  private readonly pending = new Map<number, PendingWorkerRpc>();
  private state: CoLocatedWorkerClientState = { status: "idle" };
  private nextRequestId = 1;
  private nextBootToken = 1;

  constructor(
    private readonly openOptions: CoLocatedEngineOpenOptions,
    private readonly createWorker: () => CoLocatedDedicatedWorker,
    private readonly commandTimeoutMs: number,
    private readonly onCrash: (reason: string) => void,
  ) {}

  getState(): CoLocatedWorkerClientState {
    return this.state;
  }

  isReady(): boolean {
    return this.state.status === "ready";
  }

  hasWorker(): boolean {
    return this.state.status === "booting" || this.state.status === "ready";
  }

  start(onBooted: (result: CoLocatedCommandResult) => void): void {
    const token = this.nextBootToken++;
    const instance = this.createWorker();

    const onMessage = (event: Event) => {
      this.handleWorkerMessage(event);
    };
    const onError = (event: Event) => {
      if (!this.isCurrentToken(token)) {
        return;
      }
      const message =
        event instanceof ErrorEvent && event.message
          ? event.message
          : "Co-located engine Dedicated Worker crashed.";
      this.onCrash(message);
    };
    instance.addEventListener("message", onMessage);
    instance.addEventListener("error", onError);
    const detachListeners = () => {
      instance.removeEventListener?.("message", onMessage);
      instance.removeEventListener?.("error", onError);
    };

    const boot = this.boot(token, instance, detachListeners, onBooted).catch(
      (error: unknown) => {
        if (this.isCurrentToken(token)) {
          this.onCrash(describeError(error));
        }
        throw error;
      },
    );
    boot.catch(() => {});
    this.state = {
      detachListeners,
      readyPromise: boot,
      status: "booting",
      token,
      worker: instance,
    };
  }

  async runCommand(
    command: CoLocatedDomainCommand,
  ): Promise<CoLocatedCommandResult> {
    if (this.state.status === "booting") {
      await this.state.readyPromise;
    }
    if (this.state.status !== "ready") {
      throw new Error("Leader engine worker is not ready.");
    }
    const payload = await this.send(
      this.state.worker,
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
    if (this.state.status === "booting") {
      await this.state.readyPromise;
    }
    if (this.state.status !== "ready") {
      throw new Error("Leader engine worker is not ready to delete database.");
    }
    await this.send(this.state.worker, {
      id: this.nextRequestId++,
      method: "delete",
    });
  }

  stop(terminateOnly: boolean): Promise<void> {
    const current = this.state;
    if (current.status === "stopping") {
      return current.done;
    }
    if (current.status !== "booting" && current.status !== "ready") {
      this.state = { status: "idle" };
      return Promise.resolve();
    }
    const activeWorker = current.worker;
    const detachListeners = current.detachListeners;
    if (terminateOnly) {
      const done = Promise.resolve();
      this.state = { done, status: "stopping" };
      this.clearPending("Leader engine worker stopped.");
      detachListeners();
      activeWorker.terminate();
      this.state = { status: "idle" };
      return done;
    }
    const done = this.gracefulClose(activeWorker, detachListeners);
    this.state = { done, status: "stopping" };
    return done;
  }

  private isCurrentToken(token: number): boolean {
    return (
      (this.state.status === "booting" || this.state.status === "ready") &&
      this.state.token === token
    );
  }

  private async boot(
    token: number,
    instance: CoLocatedDedicatedWorker,
    detachListeners: () => void,
    onBooted: (result: CoLocatedCommandResult) => void,
  ): Promise<void> {
    const openPayload = await this.send(instance, {
      id: this.nextRequestId++,
      method: "open",
      options: this.openOptions,
    });
    if (this.state.status !== "booting" || this.state.token !== token) {
      return;
    }
    if (openPayload.kind !== "opened") {
      throw new Error("Engine worker failed to confirm open.");
    }
    const schemaPayload = await this.send(instance, {
      id: this.nextRequestId++,
      method: "ensureSchema",
    });
    if (this.state.status !== "booting" || this.state.token !== token) {
      return;
    }
    if (schemaPayload.kind !== "command") {
      throw new Error("Engine worker failed to ensure schema.");
    }
    this.state = {
      detachListeners,
      status: "ready",
      token,
      worker: instance,
    };
    onBooted(schemaPayload.result);
  }

  private send(
    target: CoLocatedDedicatedWorker,
    request: CoLocatedWorkerRequest,
  ): Promise<CoLocatedWorkerResultPayload> {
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

  private gracefulClose(
    activeWorker: CoLocatedDedicatedWorker,
    detachListeners: () => void,
  ): Promise<void> {
    const closeId = this.nextRequestId++;
    return new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timeoutId);
        this.clearPending("Leader engine worker closed.");
        detachListeners();
        activeWorker.terminate();
        this.state = { status: "idle" };
        resolve();
      };
      const closeTimeoutMs = Math.min(2_000, this.commandTimeoutMs);
      const timeoutId = setTimeout(() => {
        this.pending.delete(closeId);
        finish();
      }, closeTimeoutMs);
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
