import type {
  EngineWasmHost,
  EngineWasmHostEffect,
  EngineWasmSyncHttpHeader,
  EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import type {
  CoLocatedRustEngineRequest,
  CoLocatedRustEngineResultPayload,
} from "./coLocatedRustEngineProtocol";

const MAX_SYNC_HTTP_BODY_BYTES = 16 * 1024 * 1024;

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
  readonly onInvalidateSlices?: (sliceKeys: ReadonlyArray<string>) => void;
  readonly onSyncStatus?: (status: EngineWasmSyncStatus) => void;
  readonly onSyncError?: (error: Error) => void;
}

export interface CoLocatedRustSyncRunnerHost {
  runSerializedSyncCallback(
    fn: (engine: EngineWasmHost) => EngineWasmSyncStatus | null,
  ): Promise<void>;
}

const WS_OPEN_STATE = 1;

function extractHeaders(headers: Headers): EngineWasmSyncHttpHeader[] {
  const out: EngineWasmSyncHttpHeader[] = [];
  headers.forEach((value, name) => {
    out.push({ name, value });
  });
  return out;
}

function defaultCreateWebSocket(url: string): CoLocatedSyncWebSocketLike {
  return new WebSocket(url);
}

async function assertDeclaredContentLength(
  response: Response,
  maxBytes: number,
): Promise<void> {
  const declaredHeader = response.headers.get("content-length");
  if (declaredHeader === null) {
    return;
  }
  const declared = Number(declaredHeader);
  if (!Number.isFinite(declared) || declared <= maxBytes) {
    return;
  }
  try {
    await response.body?.cancel();
  } catch {
    // Best-effort stream cancel.
  }
  throw new Error(
    `HTTP response content-length (${declared} bytes) exceeds ${maxBytes}-byte limit`,
  );
}

async function readStreamBounded(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new Error(
          `HTTP response body (${totalBytes} bytes) exceeds ${maxBytes}-byte limit`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function readBoundedResponseBody(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  await assertDeclaredContentLength(response, maxBytes);
  if (response.body) {
    return readStreamBounded(response.body, maxBytes);
  }
  const raw = new Uint8Array(await response.arrayBuffer());
  if (raw.byteLength > maxBytes) {
    throw new Error(
      `HTTP response body (${raw.byteLength} bytes) exceeds ${maxBytes}-byte limit`,
    );
  }
  return raw;
}

/**
 * Async Dedicated Worker effect driver executing [`EngineWasmHostEffect`]
 * emitted by `tearleads-engine-wasm`'s step-driven `WasmSyncRuntime`.
 *
 * Uses async `fetch()` (with `AbortController`), `WebSocket`, and timers so
 * the Dedicated Worker event loop stays completely non-blocking for local
 * SQLite UI queries while network I/O is in flight.
 */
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
  private readonly onInvalidateSlices:
    | ((sliceKeys: ReadonlyArray<string>) => void)
    | undefined;
  private readonly onSyncStatus:
    | ((status: EngineWasmSyncStatus) => void)
    | undefined;
  private readonly onSyncError: ((error: Error) => void) | undefined;

  private generation = 0;
  private wsGeneration = 0;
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
    this.onInvalidateSlices = options.onInvalidateSlices;
    this.onSyncStatus = options.onSyncStatus;
    this.onSyncError = options.onSyncError;
  }

  reportError(error: unknown): void {
    if (!this.onSyncError) {
      return;
    }
    this.onSyncError(error instanceof Error ? error : new Error(String(error)));
  }

  abortInFlightFetches(): void {
    for (const controller of this.inFlightControllers.values()) {
      controller.abort();
    }
    this.inFlightControllers.clear();
  }

  applyStatus(status: EngineWasmSyncStatus): void {
    this.onSyncStatus?.(status);
    const currentGen = this.generation;
    for (const effect of status.effects) {
      if (this.generation !== currentGen) {
        return;
      }
      this.executeEffect(effect, currentGen);
    }
  }

  /**
   * Cancels all pending HTTP requests, closes the active WebSocket, clears all
   * timers, and invalidates stale async callbacks.
   */
  stop(): void {
    this.generation += 1;
    this.wsGeneration += 1;
    this.abortInFlightFetches();
    for (const handle of this.timers.values()) {
      this.clearTimeoutImpl(handle);
    }
    this.timers.clear();
    this.closeActiveSocket(1000, "worker_stopped");
  }

  private executeEffect(effect: EngineWasmHostEffect, gen: number): void {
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
      case "invalidateSlices":
        this.onInvalidateSlices?.(effect.sliceKeys);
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
    void this.runHttpFetch(effect.requestId, effect.url, init, gen);
  }

  private async runHttpFetch(
    requestId: number,
    url: string,
    init: RequestInit,
    gen: number,
  ): Promise<void> {
    try {
      const response = await this.fetchImpl(url, init);
      const rawBody = await readBoundedResponseBody(
        response,
        MAX_SYNC_HTTP_BODY_BYTES,
      );
      this.inFlightControllers.delete(requestId);
      if (this.generation !== gen) {
        return;
      }
      const responseHeaders = extractHeaders(response.headers);
      await this.deliverCallback(gen, (engine) =>
        engine.syncDeliverHttpResponse(requestId, {
          body: rawBody,
          headers: responseHeaders,
          status: response.status,
        }),
      );
    } catch (error: unknown) {
      this.inFlightControllers.delete(requestId);
      if (this.generation !== gen) {
        return;
      }
      const message =
        error instanceof Error && error.message.length > 0
          ? error.message
          : String(error);
      await this.deliverCallback(gen, (engine) =>
        engine.syncDeliverHttpError(requestId, message),
      );
    }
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
    if (!sock) {
      return;
    }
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
        this.timers.delete(timerId);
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
    if (existing !== undefined) {
      this.clearTimeoutImpl(existing);
      this.timers.delete(timerId);
    }
  }

  private async deliverCallback(
    gen: number,
    fn: (engine: EngineWasmHost) => EngineWasmSyncStatus,
  ): Promise<void> {
    await this.host.runSerializedSyncCallback((engine) => {
      if (this.generation !== gen) {
        return null;
      }
      const nextStatus = fn(engine);
      this.applyStatus(nextStatus);
      return nextStatus;
    });
  }
}

export type CoLocatedRustSyncCommandRequest = Extract<
  CoLocatedRustEngineRequest,
  { readonly method: "syncStart" | "syncNow" | "syncStatus" | "syncLogout" }
>;

export function dispatchRustSyncCommand(
  engine: EngineWasmHost,
  request: CoLocatedRustSyncCommandRequest,
  syncRunner?: CoLocatedRustSyncEffectRunner,
): CoLocatedRustEngineResultPayload {
  switch (request.method) {
    case "syncStart": {
      syncRunner?.stop();
      engine.syncInit(request.config);
      engine.syncSetSession(request.session);
      if (request.initialCrawl !== false) {
        engine.syncRequestCrawl();
      }
      const status = engine.syncStep();
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
    case "syncNow": {
      engine.syncRequestCrawl({
        ...(request.parentId !== undefined
          ? { parentId: request.parentId }
          : {}),
        ...(request.containerId !== undefined
          ? { containerId: request.containerId }
          : {}),
      });
      const status = engine.syncStep();
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
    case "syncStatus":
      return { kind: "syncStatus", status: engine.syncStatus() };
    case "syncLogout": {
      syncRunner?.abortInFlightFetches();
      const status = engine.syncLogout();
      syncRunner?.applyStatus(status);
      return { kind: "syncStatus", status };
    }
  }
}
