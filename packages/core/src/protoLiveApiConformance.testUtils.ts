import { readFileSync } from "node:fs";
import {
  type EngineProtoClients,
  RealtimeState,
  SyncHttpMethod,
} from "./engineProtoClients";
import type {
  HostEffect,
  SendHttpEffect,
  SyncStatus,
  SyncWorkflowResult,
} from "./generated/tearleads/engine/v1/sync_types_pb";

const {
  TEARLEADS_LIVE_API_ORIGIN: LIVE_ORIGIN,
  TEARLEADS_LIVE_API_PROVISION_FILE: PROVISION_FILE,
} = process.env;

export const HAS_LIVE_API = Boolean(LIVE_ORIGIN && PROVISION_FILE);

export interface AliceProvision {
  readonly apiOrigin: string;
  readonly deviceId: string;
  readonly keys: {
    readonly encSk: Uint8Array;
    readonly rootRecoveryPk: Uint8Array;
    readonly rootSigningPk: Uint8Array;
    readonly signingPk: Uint8Array;
    readonly signingSk: Uint8Array;
  };
  readonly organizationId: string;
  readonly rootContainerId: string;
  readonly userId: string;
}

type DriverSocketState =
  | { readonly status: "idle" }
  | { readonly status: "connecting"; readonly socket: WebSocket }
  | { readonly status: "open"; readonly socket: WebSocket }
  | { readonly status: "disposed" };

function decodeBase64(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, "base64"));
}

export function getProp(obj: Record<string, unknown>, key: string): unknown {
  return obj[key];
}

function readStringField(obj: Record<string, unknown>, key: string): string {
  const val = getProp(obj, key);
  if (typeof val !== "string" || val.length === 0) {
    throw new Error(`Missing string field ${key}`);
  }
  return val;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function loadAliceProvision(): AliceProvision {
  if (!LIVE_ORIGIN || !PROVISION_FILE) {
    throw new Error("Live API environment variables are not set");
  }
  const parsed: unknown = JSON.parse(readFileSync(PROVISION_FILE, "utf8"));
  const aliceRaw = isRecord(parsed) ? getProp(parsed, "alice") : undefined;
  if (!isRecord(aliceRaw)) {
    throw new Error("Invalid provision JSON: missing alice");
  }
  const devices = getProp(aliceRaw, "devices");
  if (!Array.isArray(devices) || !isRecord(devices[0])) {
    throw new Error("Invalid provision JSON: missing alice.devices[0]");
  }
  const dev = devices[0];
  return {
    apiOrigin: LIVE_ORIGIN,
    deviceId: readStringField(dev, "deviceId"),
    keys: {
      encSk: decodeBase64(readStringField(dev, "encapsulationSecretKeyB64")),
      rootRecoveryPk: decodeBase64(
        readStringField(aliceRaw, "rootRecoveryPublicKeyB64"),
      ),
      rootSigningPk: decodeBase64(
        readStringField(aliceRaw, "rootSigningPublicKeyB64"),
      ),
      signingPk: decodeBase64(readStringField(dev, "signingPublicKeyB64")),
      signingSk: decodeBase64(readStringField(dev, "signingSecretKeyB64")),
    },
    organizationId: readStringField(aliceRaw, "organizationId"),
    rootContainerId: readStringField(aliceRaw, "rootContainerId"),
    userId: readStringField(aliceRaw, "userId"),
  };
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
  private readonly expectedOrigin: string;
  private readonly observedWorkflows = new Map<bigint, SyncWorkflowResult>();
  private readonly timers = new Map<bigint, ReturnType<typeof setTimeout>>();
  private socketState: DriverSocketState = { status: "idle" };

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

  async runWorkflow(
    started: SyncStatus | undefined,
  ): Promise<SyncWorkflowResult> {
    if (!started) {
      throw new Error("Missing SyncStatus from workflow start");
    }
    const workflowId =
      started.activeForegroundWorkflowIds.at(-1) ??
      (started.lastWorkflowResult
        ? workflowRequestId(started.lastWorkflowResult)
        : undefined);
    if (workflowId === undefined) {
      throw new Error("Initiating workflow response carried no workflowId");
    }
    await this.applyStatus(started);
    return this.waitForWorkflow(workflowId);
  }

  async applyStatus(initial: SyncStatus | undefined): Promise<SyncStatus> {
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
    if (id !== undefined) {
      this.observedWorkflows.set(id, wf);
    }
  }

  private executeEffect(
    effect: HostEffect,
  ): Promise<SyncStatus | undefined> | SyncStatus | undefined {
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
      this.socketState =
        this.socketState.status === "disposed"
          ? { status: "disposed" }
          : { status: "idle" };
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
    this.socketState = { status: "idle" };
    prev.close(code);
    return this.clients.sync.syncOnWsClose({ code }).status;
  }

  private scheduleTimer(timerId: bigint, delayMs: bigint): undefined {
    this.cancelTimer(timerId);
    const handle = setTimeout(() => {
      this.timers.delete(timerId);
      if (this.socketState.status === "disposed") return;
      void this.applyStatus(this.clients.sync.syncOnTimer({ timerId }).status);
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
      this.socketState = { status: "idle" };
      prev.close(1000);
    }
    if (this.socketState.status === "disposed") {
      return Promise.resolve(undefined);
    }
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      this.socketState = { socket, status: "connecting" };
      socket.addEventListener("open", () => {
        if (!this.isCurrentSocket(socket)) {
          socket.close(1000);
          resolve(undefined);
          return;
        }
        this.socketState = { socket, status: "open" };
        resolve(this.clients.sync.syncOnWsOpen({}).status);
      });
      socket.addEventListener("message", (event) => {
        if (!this.isCurrentSocket(socket) || typeof event.data !== "string") {
          return;
        }
        void this.applyStatus(
          this.clients.sync.syncOnWsFrame({ text: event.data }).status,
        );
      });
      socket.addEventListener("close", (event) => {
        if (!this.isCurrentSocket(socket)) return;
        this.socketState = { status: "idle" };
        void this.applyStatus(
          this.clients.sync.syncOnWsClose({ code: event.code }).status,
        );
      });
      socket.addEventListener("error", () => {
        if (
          this.socketState.status === "connecting" &&
          this.socketState.socket === socket
        ) {
          this.socketState = { status: "idle" };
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
      const wf = this.observedWorkflows.get(workflowId);
      if (wf) {
        this.observedWorkflows.delete(workflowId);
        return wf;
      }
      await Bun.sleep(15);
    }
    throw new Error(`Timed out waiting for workflow id=${String(workflowId)}`);
  }

  async waitForRealtimeReady(): Promise<SyncStatus> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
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
    const status = this.clients.sync.getSyncStatus({}).status;
    throw new Error(
      `Timed out waiting for realtime WebSocket acknowledgment (state=${String(status?.realtimeState)}, treeReady=${String(status?.treeReady)})`,
    );
  }

  dispose(): void {
    const prev = this.socketState;
    this.socketState = { status: "disposed" };
    for (const handle of this.timers.values()) {
      clearTimeout(handle);
    }
    this.timers.clear();
    if (prev.status === "connecting" || prev.status === "open") {
      prev.socket.close(1000);
    }
  }
}

export function parseRemoteWorkflowPayload(wf: SyncWorkflowResult): {
  readonly data: Record<string, unknown>;
  readonly requestId: bigint;
} {
  if (wf.result.case !== "remoteWorkflow") {
    throw new Error(
      `Expected remoteWorkflow result, got ${String(wf.result.case)}`,
    );
  }
  const res = wf.result.value;
  if (!res.ok) {
    throw new Error(`Remote workflow failed: ${res.error ?? "unknown error"}`);
  }
  if (res.requestId === undefined) {
    throw new Error("RemoteWorkflowResult missing required requestId");
  }
  const parsed: unknown = JSON.parse(res.dataJson ?? "{}");
  if (!isRecord(parsed)) {
    throw new Error("Expected workflow JSON object");
  }
  return { data: parsed, requestId: res.requestId };
}
