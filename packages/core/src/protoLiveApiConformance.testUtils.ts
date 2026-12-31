import {
  type EngineProtoClients,
  RealtimeState,
  SyncHttpMethod,
} from "./engine-proto/engineProtoClients";
import type {
  HostEffect,
  SendHttpEffect,
  SyncStatus,
  SyncWorkflowResult,
} from "./generated/tearleads/engine/v1/sync_types_pb";

type DriverSocketState =
  | { readonly status: "idle" }
  | { readonly status: "connecting"; readonly socket: WebSocket }
  | { readonly status: "open"; readonly socket: WebSocket }
  | { readonly status: "disposed" };

type DriverSocketEvent =
  | { readonly type: "connect"; readonly socket: WebSocket }
  | { readonly type: "opened"; readonly socket: WebSocket }
  | { readonly type: "closed"; readonly socket?: WebSocket }
  | { readonly type: "dispose" };

function nextSocketState(
  state: DriverSocketState,
  event: DriverSocketEvent,
): DriverSocketState {
  if (state.status === "disposed" || event.type === "dispose") {
    return { status: "disposed" };
  }
  switch (event.type) {
    case "connect":
      return { socket: event.socket, status: "connecting" };
    case "opened":
      return state.status === "connecting" && state.socket === event.socket
        ? { socket: event.socket, status: "open" }
        : state;
    case "closed":
      if (event.socket === undefined) {
        return { status: "idle" };
      }
      return (state.status === "connecting" || state.status === "open") &&
        state.socket === event.socket
        ? { status: "idle" }
        : state;
  }
}

const HTTP_METHOD_NAMES: Partial<Record<SyncHttpMethod, string>> = {
  [SyncHttpMethod.DELETE]: "DELETE",
  [SyncHttpMethod.GET]: "GET",
  [SyncHttpMethod.PATCH]: "PATCH",
  [SyncHttpMethod.POST]: "POST",
  [SyncHttpMethod.PUT]: "PUT",
};

function httpMethodName(method: SyncHttpMethod): string {
  const name = HTTP_METHOD_NAMES[method];
  if (!name) {
    throw new Error(`Unsupported SyncHttpMethod: ${String(method)}`);
  }
  return name;
}

function workflowRequestId(wf: SyncWorkflowResult): bigint | undefined {
  return wf.result.case === undefined ? undefined : wf.result.value.requestId;
}

export class TsBlackBoxSyncDriver {
  readonly clients: EngineProtoClients;
  readonly invalidatedSlices = new Set<string>();
  readonly observedEffects = new Set<string>();
  private readonly expectedOrigin: string;
  private readonly observedWorkflows = new Map<bigint, SyncWorkflowResult>();
  private readonly consumedWorkflowIds = new Set<bigint>();
  private readonly timers = new Map<bigint, ReturnType<typeof setTimeout>>();
  private socketState: DriverSocketState = { status: "idle" };
  private backgroundError: unknown;

  constructor(clients: EngineProtoClients, apiOrigin: string) {
    this.clients = clients;
    this.expectedOrigin = new URL(apiOrigin).origin;
  }

  private isDisposed(): boolean {
    return this.socketState.status === "disposed";
  }

  private isCurrentSocket(socket: WebSocket): boolean {
    return (
      (this.socketState.status === "connecting" ||
        this.socketState.status === "open") &&
      this.socketState.socket === socket
    );
  }

  private throwIfBackgroundFailed(): void {
    if (this.backgroundError !== undefined) {
      throw this.backgroundError;
    }
  }

  private runBackground(task: () => Promise<unknown>): void {
    Promise.resolve()
      .then(task)
      .catch((error: unknown) => {
        if (!this.isDisposed() && this.backgroundError === undefined) {
          this.backgroundError = error;
        }
      });
  }

  async runWorkflow(
    started: SyncStatus | undefined,
  ): Promise<SyncWorkflowResult> {
    this.throwIfBackgroundFailed();
    if (!started) {
      throw new Error("Missing SyncStatus from workflow start");
    }
    const activeId = [...started.activeForegroundWorkflowIds]
      .reverse()
      .find((id) => !this.consumedWorkflowIds.has(id));
    const fallbackId = started.lastWorkflowResult
      ? workflowRequestId(started.lastWorkflowResult)
      : undefined;
    const workflowId =
      activeId ??
      (fallbackId !== undefined && !this.consumedWorkflowIds.has(fallbackId)
        ? fallbackId
        : undefined);
    if (workflowId === undefined) {
      throw new Error("Initiating workflow response carried no fresh id");
    }
    await this.applyStatus(started);
    return this.waitForWorkflow(workflowId);
  }

  async applyStatus(initial: SyncStatus | undefined): Promise<SyncStatus> {
    this.throwIfBackgroundFailed();
    if (!initial) {
      throw new Error("Missing SyncStatus");
    }
    this.recordWorkflow(initial);
    let latest = initial;
    let queue: readonly HostEffect[] = initial.effects;
    while (queue.length > 0 && !this.isDisposed()) {
      const nextQueue: HostEffect[] = [];
      for (const effect of queue) {
        if (this.isDisposed()) break;
        const next = await this.executeEffect(effect);
        this.throwIfBackgroundFailed();
        if (next && !this.isDisposed()) {
          this.recordWorkflow(next);
          latest = next;
          nextQueue.push(...next.effects);
        }
      }
      queue = nextQueue;
    }
    return latest;
  }

  private recordWorkflow(status: SyncStatus): void {
    const wf = status.lastWorkflowResult;
    if (!wf) return;
    const id = workflowRequestId(wf);
    if (id !== undefined && !this.consumedWorkflowIds.has(id)) {
      this.observedWorkflows.set(id, wf);
    }
  }

  private executeEffect(
    effect: HostEffect,
  ): Promise<SyncStatus | undefined> | SyncStatus | undefined {
    if (effect.effect.case !== undefined) {
      this.observedEffects.add(effect.effect.case);
    }
    switch (effect.effect.case) {
      case "sendHttp":
        return this.runHttp(effect.effect.value);
      case "connectWebSocket":
        return this.openWs(effect.effect.value.url);
      case "sendWebSocket":
        return this.sendWsFrame(effect.effect.value.frame);
      case "closeWebSocket":
        return this.closeActiveWs(1000);
      case "scheduleTimer":
        return this.scheduleTimer(
          effect.effect.value.timerId,
          effect.effect.value.delayMs,
        );
      case "cancelTimer":
        this.cancelTimer(effect.effect.value.timerId);
        return undefined;
      case "invalidateSlices":
        for (const key of effect.effect.value.sliceKeys) {
          this.invalidatedSlices.add(key);
        }
        return undefined;
      default:
        return undefined;
    }
  }

  private sendWsFrame(
    frame:
      | { readonly case: "text"; readonly value: string }
      | { readonly case: "binary"; readonly value: Uint8Array }
      | { readonly case: undefined; readonly value?: undefined },
  ): SyncStatus | undefined {
    if (frame.case === undefined) return undefined;
    if (
      this.socketState.status !== "open" ||
      this.socketState.socket.readyState !== WebSocket.OPEN
    ) {
      this.socketState = nextSocketState(this.socketState, { type: "closed" });
      return this.clients.sync.syncOnWsClose({ code: 1006 }).status;
    }
    if (frame.case === "text") {
      this.socketState.socket.send(frame.value);
    } else {
      this.socketState.socket.send(frame.value.slice());
    }
    return undefined;
  }

  private closeActiveWs(code: number): SyncStatus | undefined {
    if (
      this.socketState.status !== "connecting" &&
      this.socketState.status !== "open"
    ) {
      return undefined;
    }
    const prev = this.socketState.socket;
    this.socketState = nextSocketState(this.socketState, { type: "closed" });
    prev.close(code);
    return this.clients.sync.syncOnWsClose({ code }).status;
  }

  private scheduleTimer(timerId: bigint, delayMs: bigint): undefined {
    this.cancelTimer(timerId);
    const handle = setTimeout(() => {
      this.timers.delete(timerId);
      if (this.isDisposed()) return;
      this.runBackground(() =>
        this.applyStatus(this.clients.sync.syncOnTimer({ timerId }).status),
      );
    }, Number(delayMs));
    this.timers.set(timerId, handle);
    return undefined;
  }

  private cancelTimer(timerId: bigint): void {
    const handle = this.timers.get(timerId);
    if (handle) {
      clearTimeout(handle);
      this.timers.delete(timerId);
    }
  }

  private async runHttp(req: SendHttpEffect): Promise<SyncStatus | undefined> {
    const hasAuth = req.headers.some(
      (h) => h.name.toLowerCase() === "authorization",
    );
    if (hasAuth && new URL(req.url).origin !== this.expectedOrigin) {
      return this.clients.sync.syncDeliverHttpError({
        message: "Refused cross-origin Authorization header",
        requestId: req.requestId,
        responseRejected: true,
      }).status;
    }
    const headers = new Headers();
    for (const h of req.headers) {
      headers.append(h.name, h.value);
    }
    try {
      const init: RequestInit = {
        headers,
        method: httpMethodName(req.method),
        redirect: "manual",
      };
      if (req.body !== undefined) {
        init.body = req.body.slice();
      }
      const res = await fetch(req.url, init);
      const body = new Uint8Array(await res.arrayBuffer());
      if (this.isDisposed()) return undefined;
      const respHeaders: { name: string; value: string }[] = [];
      res.headers.forEach((value, name) => {
        respHeaders.push({ name, value });
      });
      return this.clients.sync.syncDeliverHttpResponse({
        body,
        headers: respHeaders,
        requestId: req.requestId,
        status: res.status,
      }).status;
    } catch (error) {
      if (this.isDisposed()) return undefined;
      return this.clients.sync.syncDeliverHttpError({
        message: error instanceof Error ? error.message : String(error),
        requestId: req.requestId,
        responseRejected: false,
      }).status;
    }
  }

  private openWs(url: string): Promise<SyncStatus | undefined> {
    if (
      this.socketState.status === "connecting" ||
      this.socketState.status === "open"
    ) {
      const prev = this.socketState.socket;
      this.socketState = nextSocketState(this.socketState, { type: "closed" });
      prev.close(1000);
    }
    if (this.isDisposed()) {
      return Promise.resolve(undefined);
    }
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      this.socketState = nextSocketState(this.socketState, {
        socket,
        type: "connect",
      });
      socket.addEventListener("open", () => {
        if (!this.isCurrentSocket(socket)) {
          socket.close(1000);
          resolve(undefined);
          return;
        }
        this.socketState = nextSocketState(this.socketState, {
          socket,
          type: "opened",
        });
        resolve(this.clients.sync.syncOnWsOpen({}).status);
      });
      socket.addEventListener("message", (event) => {
        if (!this.isCurrentSocket(socket) || typeof event.data !== "string") {
          return;
        }
        const text = event.data;
        this.runBackground(() =>
          this.applyStatus(this.clients.sync.syncOnWsFrame({ text }).status),
        );
      });
      socket.addEventListener("close", (event) => {
        if (!this.isCurrentSocket(socket)) return;
        this.socketState = nextSocketState(this.socketState, {
          socket,
          type: "closed",
        });
        const code = event.code;
        this.runBackground(() =>
          this.applyStatus(this.clients.sync.syncOnWsClose({ code }).status),
        );
      });
      socket.addEventListener("error", () => {
        if (
          this.socketState.status === "connecting" &&
          this.socketState.socket === socket
        ) {
          this.socketState = nextSocketState(this.socketState, {
            socket,
            type: "closed",
          });
          reject(new Error("WebSocket connection failed"));
        }
      });
    });
  }

  private async waitForWorkflow(
    workflowId: bigint,
  ): Promise<SyncWorkflowResult> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      this.throwIfBackgroundFailed();
      const wf = this.observedWorkflows.get(workflowId);
      if (wf) {
        this.observedWorkflows.delete(workflowId);
        this.consumedWorkflowIds.add(workflowId);
        return wf;
      }
      await Bun.sleep(15);
    }
    this.throwIfBackgroundFailed();
    throw new Error(`Timed out waiting for workflow id=${String(workflowId)}`);
  }

  async waitForRealtimeReady(): Promise<SyncStatus> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      this.throwIfBackgroundFailed();
      const status = this.clients.sync.getSyncStatus({}).status;
      if (
        status &&
        status.realtimeState === RealtimeState.ACKNOWLEDGED &&
        status.treeReady
      ) {
        return status;
      }
      await Bun.sleep(15);
    }
    this.throwIfBackgroundFailed();
    const status = this.clients.sync.getSyncStatus({}).status;
    throw new Error(
      `Timed out waiting for realtime WebSocket acknowledgment (state=${String(status?.realtimeState)}, treeReady=${String(status?.treeReady)})`,
    );
  }

  dispose(): void {
    const prev = this.socketState;
    this.socketState = nextSocketState(this.socketState, { type: "dispose" });
    for (const handle of this.timers.values()) {
      clearTimeout(handle);
    }
    this.timers.clear();
    if (prev.status === "connecting" || prev.status === "open") {
      prev.socket.close(1000);
    }
  }
}
