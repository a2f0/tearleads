import {
  diffEngineSliceRevisions,
  type EngineSliceMethods,
  type EngineWasmHostEffect,
  type EngineWasmSyncMethods,
  type EngineWasmSyncStatus,
  indexEngineSliceRevisions,
} from "@tearleads/core/engine-wasm";
import {
  DEFAULT_SYNC_HTTP_TIMEOUT_MS,
  type EngineHttpMetricEvent,
  executeBoundedSyncHttpFetch,
  maxSyncHttpBodyBytesForRequest,
} from "./coLocatedRustSyncHttp";

export interface CoLocatedSyncWebSocketLike {
  readonly readyState: number;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(
    type: "message",
    listener: (event: { readonly data: unknown }) => void,
  ): void;
  addEventListener(
    type: "close",
    listener: (event: { readonly code?: number }) => void,
  ): void;
  addEventListener(type: "error", listener: () => void): void;
  send(data: string | Uint8Array<ArrayBuffer>): void;
  close(code?: number, reason?: string): void;
}

export interface CoLocatedSyncNetworkOptions {
  readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  readonly createWebSocket?: (url: string) => CoLocatedSyncWebSocketLike;
  readonly setTimeoutImpl?: (
    callback: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  readonly clearTimeoutImpl?: (id: ReturnType<typeof setTimeout>) => void;
  readonly httpTimeoutMs?: number;
  readonly onHttpMetric?: (event: EngineHttpMetricEvent) => void;
  readonly onInvalidateSlices?: (sliceKeys: ReadonlyArray<string>) => void;
  readonly onSyncStatus?: (status: EngineWasmSyncStatus) => void;
  readonly onSyncError?: (error: Error) => void;
}

type MaybePromise<T> = T | Promise<T>;

export type CoLocatedRustSyncEngine = {
  readonly [K in keyof EngineWasmSyncMethods]: EngineWasmSyncMethods[K] extends (
    ...args: infer A
  ) => infer R
    ? (...args: A) => MaybePromise<R>
    : EngineWasmSyncMethods[K];
} & {
  readonly listSliceRevisions?: () => MaybePromise<
    ReturnType<EngineSliceMethods["listSliceRevisions"]>
  >;
};

export interface CoLocatedRustSyncRunnerHost {
  runSerializedSyncCallback(
    fn: (
      engine: CoLocatedRustSyncEngine,
    ) => MaybePromise<EngineWasmSyncStatus | null>,
  ): Promise<void>;
}

const WS_OPEN_STATE = 1;

function defaultCreateWebSocket(url: string): CoLocatedSyncWebSocketLike {
  return new WebSocket(url);
}

/**
 * Async Dedicated Worker effect driver executing {@link EngineWasmHostEffect}
 * emitted by `tearleads-engine-wasm`'s step-driven `WasmSyncRuntime`.
 *
 * Uses async `fetch()` (with `AbortController` and bounded timeout),
 * `WebSocket`, and timers so the Dedicated Worker event loop stays completely
 * non-blocking for local SQLite UI queries while network I/O is in flight.
 */
export interface ActiveRustSyncConfigKey {
  readonly apiOrigin: string;
  readonly appKind: string;
  readonly deviceId: string;
  readonly userId: string;
}

export class CoLocatedRustSyncEffectRunner {
  private readonly fetchImpl: (
    input: string,
    init?: RequestInit,
  ) => Promise<Response>;
  private readonly createWebSocket: (url: string) => CoLocatedSyncWebSocketLike;
  private readonly setTimeoutImpl: (
    callback: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  private readonly clearTimeoutImpl: (
    id: ReturnType<typeof setTimeout>,
  ) => void;
  private readonly httpTimeoutMs: number;
  private readonly onHttpMetric:
    | ((event: EngineHttpMetricEvent) => void)
    | undefined;
  private readonly onInvalidateSlices:
    | ((sliceKeys: ReadonlyArray<string>) => void)
    | undefined;
  private readonly onSyncStatus:
    | ((status: EngineWasmSyncStatus) => void)
    | undefined;
  private readonly onSyncError: ((error: Error) => void) | undefined;

  private generation = 0;
  private wsGeneration = 0;
  private syncActive = false;
  private activeSyncConfig: ActiveRustSyncConfigKey | null = null;
  private activeSessionToken: string | null = null;
  private activeSocket: CoLocatedSyncWebSocketLike | null = null;
  private readonly inFlightControllers = new Map<number, AbortController>();
  private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly host: CoLocatedRustSyncRunnerHost,
    options: CoLocatedSyncNetworkOptions = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.createWebSocket = options.createWebSocket ?? defaultCreateWebSocket;
    this.setTimeoutImpl =
      options.setTimeoutImpl ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearTimeoutImpl =
      options.clearTimeoutImpl ?? ((id) => clearTimeout(id));
    this.httpTimeoutMs =
      typeof options.httpTimeoutMs === "number" &&
      Number.isFinite(options.httpTimeoutMs) &&
      options.httpTimeoutMs > 0
        ? options.httpTimeoutMs
        : DEFAULT_SYNC_HTTP_TIMEOUT_MS;
    this.onHttpMetric = options.onHttpMetric;
    this.onInvalidateSlices = options.onInvalidateSlices;
    this.onSyncStatus = options.onSyncStatus;
    this.onSyncError = options.onSyncError;
  }

  reportError(error: unknown): void {
    if (!this.onSyncError) {
      return;
    }
    try {
      this.onSyncError(
        error instanceof Error ? error : new Error(String(error)),
      );
    } catch {
      // Host error callbacks must never throw into the worker queue.
    }
  }

  abortInFlightFetches(): void {
    for (const controller of this.inFlightControllers.values()) {
      controller.abort();
    }
    this.inFlightControllers.clear();
  }

  isSyncActive(): boolean {
    return this.syncActive;
  }

  setActiveSyncConfig(
    config: ActiveRustSyncConfigKey,
    sessionToken: string | null,
  ): void {
    this.activeSyncConfig = {
      apiOrigin: config.apiOrigin,
      appKind: config.appKind,
      deviceId: config.deviceId,
      userId: config.userId,
    };
    this.activeSessionToken = sessionToken;
  }

  setActiveSessionToken(sessionToken: string | null): void {
    this.activeSessionToken = sessionToken;
  }

  clearActiveSyncConfig(): void {
    this.activeSyncConfig = null;
    this.activeSessionToken = null;
  }

  matchesActiveSyncConfig(config: ActiveRustSyncConfigKey): boolean {
    const current = this.activeSyncConfig;
    return (
      current !== null &&
      current.apiOrigin === config.apiOrigin &&
      current.appKind === config.appKind &&
      current.deviceId === config.deviceId &&
      current.userId === config.userId
    );
  }

  matchesActiveSessionToken(token: string): boolean {
    return this.activeSessionToken === token;
  }

  applyStatus(
    status: EngineWasmSyncStatus,
    extraDirtySlices: ReadonlyArray<string> = [],
  ): void {
    this.syncActive = status.lifecycle === "active" && status.authenticated;
    const currentGen = this.generation;
    const dirtySlices = new Set<string>(extraDirtySlices);
    for (const effect of status.effects) {
      if (this.generation !== currentGen) {
        return;
      }
      if (effect.type === "invalidateSlices") {
        for (const key of effect.sliceKeys) {
          dirtySlices.add(key);
        }
        continue;
      }
      this.executeEffect(effect, currentGen);
    }
    this.notifyStatusObservers(dirtySlices, status);
  }

  private notifyStatusObservers(
    dirtySlices: ReadonlySet<string>,
    status: EngineWasmSyncStatus,
  ): void {
    if (dirtySlices.size > 0 && this.onInvalidateSlices) {
      try {
        this.onInvalidateSlices(Array.from(dirtySlices));
      } catch (error: unknown) {
        this.reportError(error);
      }
    }
    if (this.onSyncStatus) {
      try {
        this.onSyncStatus(status);
      } catch (error: unknown) {
        this.reportError(error);
      }
    }
  }

  /**
   * Cancels all pending HTTP requests, closes the active WebSocket, clears all
   * timers, and invalidates stale async callbacks.
   */
  stop(): void {
    this.generation += 1;
    this.wsGeneration += 1;
    this.syncActive = false;
    this.clearActiveSyncConfig();
    this.abortInFlightFetches();
    for (const handle of this.timers.values()) {
      this.clearTimeoutImpl(handle);
    }
    this.timers.clear();
    this.closeActiveSocket(1000, "worker_stopped");
  }

  private executeEffect(
    effect: Exclude<
      EngineWasmHostEffect,
      { readonly type: "invalidateSlices" }
    >,
    gen: number,
  ): void {
    switch (effect.type) {
      case "sendHttp":
        this.startHttpRequest(effect, gen);
        return;
      case "connectWebSocket":
        this.connectSocket(effect.url, gen);
        return;
      case "sendWebSocket":
        this.sendSocketFrame(effect.text, effect.bytes);
        return;
      case "closeWebSocket":
        this.closeActiveSocket(
          effect.code ?? undefined,
          effect.reason ?? undefined,
        );
        return;
      case "scheduleTimer":
        this.scheduleTimer(effect.timerId, effect.delayMs, gen);
        return;
      case "cancelTimer":
        this.cancelTimer(effect.timerId);
        return;
    }
  }

  private startHttpRequest(
    effect: Extract<EngineWasmHostEffect, { readonly type: "sendHttp" }>,
    gen: number,
  ): void {
    const controller = new AbortController();
    this.inFlightControllers.set(effect.requestId, controller);
    const headers = new Headers();
    for (const h of effect.headers) {
      headers.append(h.name, h.value);
    }
    const init: RequestInit = {
      headers,
      method: effect.method,
      signal: controller.signal,
    };
    if (effect.body !== null) {
      init.body = new Uint8Array(effect.body);
    }
    const maxBodyBytes = maxSyncHttpBodyBytesForRequest(
      effect.method,
      effect.headers,
    );
    void this.runHttpFetch(
      effect.requestId,
      effect.url,
      init,
      controller,
      gen,
      maxBodyBytes,
    );
  }

  private releaseController(
    requestId: number,
    controller: AbortController,
  ): void {
    if (this.inFlightControllers.get(requestId) === controller) {
      this.inFlightControllers.delete(requestId);
    }
  }

  private async runHttpFetch(
    requestId: number,
    url: string,
    init: RequestInit,
    controller: AbortController,
    gen: number,
    maxBodyBytes: number,
  ): Promise<void> {
    const outcome = await executeBoundedSyncHttpFetch({
      clearTimeoutImpl: this.clearTimeoutImpl,
      controller,
      fetchImpl: this.fetchImpl,
      httpTimeoutMs: this.httpTimeoutMs,
      init,
      maxBodyBytes,
      onHttpMetric: this.onHttpMetric,
      requestId,
      setTimeoutImpl: this.setTimeoutImpl,
      url,
    });
    this.releaseController(requestId, controller);
    if (this.generation !== gen) {
      return;
    }
    if (outcome.ok) {
      await this.deliverCallback(gen, (engine) =>
        engine.syncDeliverHttpResponse(requestId, {
          body: outcome.body,
          headers: outcome.headers,
          status: outcome.status,
        }),
      );
      return;
    }
    await this.deliverCallback(gen, (engine) =>
      engine.syncDeliverHttpError(
        requestId,
        outcome.message,
        outcome.responseRejected,
      ),
    );
  }

  private connectSocket(url: string, gen: number): void {
    this.closeActiveSocket(1000, "reconnect");
    const socketGen = ++this.wsGeneration;
    let socket: CoLocatedSyncWebSocketLike;
    try {
      socket = this.createWebSocket(url);
    } catch {
      void this.deliverCallback(gen, (engine) => engine.syncOnWsClose(1006));
      return;
    }
    this.activeSocket = socket;
    socket.addEventListener("open", () => {
      if (this.generation !== gen || this.wsGeneration !== socketGen) {
        return;
      }
      void this.deliverCallback(gen, (engine) => engine.syncOnWsOpen());
    });
    socket.addEventListener("message", (event) => {
      if (this.generation !== gen || this.wsGeneration !== socketGen) {
        return;
      }
      if (typeof event.data !== "string") {
        // Tearleads server-events WebSocket protocol is UTF-8 JSON text-only.
        this.reportError(
          new Error("Unexpected binary frame on server-events WebSocket"),
        );
        this.closeActiveSocket(1003, "unsupported_binary_frame");
        return;
      }
      const frameText = event.data;
      void this.deliverCallback(gen, (engine) =>
        engine.syncOnWsFrame(frameText),
      );
    });
    socket.addEventListener("close", (event) => {
      if (this.generation !== gen || this.wsGeneration !== socketGen) {
        return;
      }
      this.activeSocket = null;
      const closeCode = typeof event.code === "number" ? event.code : undefined;
      void this.deliverCallback(gen, (engine) =>
        engine.syncOnWsClose(closeCode),
      );
    });
  }

  private sendSocketFrame(text: string | null, bytes: Uint8Array | null): void {
    if (!this.activeSocket || this.activeSocket.readyState !== WS_OPEN_STATE) {
      return;
    }
    try {
      if (text !== null) {
        this.activeSocket.send(text);
      } else if (bytes !== null) {
        this.activeSocket.send(new Uint8Array(bytes));
      }
    } catch {
      // Underlying close event will trigger reconnect backoff.
    }
  }

  private closeActiveSocket(code?: number, reason?: string): void {
    const sock = this.activeSocket;
    this.activeSocket = null;
    if (!sock) return;
    try {
      sock.close(code, reason);
    } catch {
      // Best-effort close.
    }
  }

  private scheduleTimer(timerId: number, delayMs: number, gen: number): void {
    this.cancelTimer(timerId);
    const handle = this.setTimeoutImpl(
      () => {
        if (this.timers.get(timerId) === handle) {
          this.timers.delete(timerId);
        }
        if (this.generation !== gen) {
          return;
        }
        void this.deliverCallback(gen, (engine) => engine.syncOnTimer(timerId));
      },
      Math.max(0, delayMs),
    );
    this.timers.set(timerId, handle);
  }

  private cancelTimer(timerId: number): void {
    const existing = this.timers.get(timerId);
    if (existing === undefined) return;
    this.clearTimeoutImpl(existing);
    this.timers.delete(timerId);
  }

  private async deliverCallback(
    gen: number,
    fn: (engine: CoLocatedRustSyncEngine) => MaybePromise<EngineWasmSyncStatus>,
  ): Promise<void> {
    await this.host.runSerializedSyncCallback(async (engine) => {
      if (this.generation !== gen) return null;
      const before = engine.listSliceRevisions
        ? indexEngineSliceRevisions(await engine.listSliceRevisions())
        : null;
      if (this.generation !== gen) return null;
      const nextStatus = await fn(engine);
      if (this.generation !== gen) return null;
      const dirtyFromRevs =
        before !== null && engine.listSliceRevisions
          ? diffEngineSliceRevisions(before, await engine.listSliceRevisions())
          : [];
      if (this.generation !== gen) return null;
      this.applyStatus(nextStatus, dirtyFromRevs);
      return nextStatus;
    });
  }
}
