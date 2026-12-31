import { describe, expect, test } from "bun:test";
import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import {
  CoLocatedRustSyncEffectRunner,
  type CoLocatedRustSyncEngine,
} from "../coLocatedRustSyncRunner";
import { isCoLocatedRustEnginePushEvent } from "../protocol/coLocatedRustEngineProtocol";
import {
  type CoLocatedSyncWebSocketCloseEvent,
  type CoLocatedSyncWebSocketLike,
  formatWebSocketCloseTrace,
} from "./coLocatedRustSyncTypes";

function makeStatus(
  effects: EngineWasmSyncStatus["effects"] = [],
): EngineWasmSyncStatus {
  return {
    authenticated: true,
    credentialsInstalled: true,
    effects,
    lastWorkflowResult: null,
    lifecycle: "active",
    pendingAttachmentSyncs: [],
    pendingDocumentSyncs: [],
    pendingHttpRequestId: null,
    primaryAttention: null,
    realtimeState: "connecting",
    treeReady: false,
  };
}

class TraceWebSocket implements CoLocatedSyncWebSocketLike {
  readyState = 1;
  private readonly closeListeners: Array<
    (event: CoLocatedSyncWebSocketCloseEvent) => void
  > = [];

  addEventListener(type: "open", listener: () => void): void;
  addEventListener(
    type: "message",
    listener: (event: { readonly data: unknown }) => void,
  ): void;
  addEventListener(
    type: "close",
    listener: (event: CoLocatedSyncWebSocketCloseEvent) => void,
  ): void;
  addEventListener(type: "error", listener: () => void): void;
  addEventListener(type: string, listener: unknown): void {
    if (type === "close" && typeof listener === "function") {
      this.closeListeners.push(
        listener as (event: CoLocatedSyncWebSocketCloseEvent) => void,
      );
    }
  }

  send(): void {}

  close(code?: number): void {
    this.readyState = 3;
    if (this.emitSyncOnClose) {
      this.emitClose({ code: code ?? 1000, wasClean: true });
    }
  }

  emitSyncOnClose = false;

  emitClose(event: CoLocatedSyncWebSocketCloseEvent): void {
    this.readyState = 3;
    for (const listener of this.closeListeners) {
      listener(event);
    }
  }
}

function createRunnerHarness(options: {
  readonly createWebSocket: (url: string) => CoLocatedSyncWebSocketLike;
  readonly onSyncTrace?: (message: string) => void;
}) {
  const closedCodes: Array<number | undefined> = [];
  const engine = {
    syncOnWsClose(code?: number) {
      closedCodes.push(code);
      return makeStatus();
    },
  } as unknown as CoLocatedRustSyncEngine;
  const runner = new CoLocatedRustSyncEffectRunner(
    {
      async runSerializedSyncCallback(fn) {
        await fn(engine);
      },
    },
    options,
  );
  return { closedCodes, runner };
}

describe("WebSocket close-code trace formatting and runner emission", () => {
  test("formatWebSocketCloseTrace formats content-free close traces and drops reason text", () => {
    expect(formatWebSocketCloseTrace({ code: 1006, wasClean: false })).toBe(
      "WebSocket: disconnected reason=closed code=1006 clean=false",
    );
    expect(formatWebSocketCloseTrace({ code: 1000, wasClean: true })).toBe(
      "WebSocket: disconnected reason=closed code=1000 clean=true",
    );
    expect(formatWebSocketCloseTrace({ code: 1001 })).toBe(
      "WebSocket: disconnected reason=closed code=1001",
    );
    expect(formatWebSocketCloseTrace({})).toBe(
      "WebSocket: disconnected reason=closed",
    );
    expect(formatWebSocketCloseTrace(undefined)).toBe(
      "WebSocket: disconnected reason=closed",
    );
    expect(formatWebSocketCloseTrace({ code: -1, wasClean: false })).toBe(
      "WebSocket: disconnected reason=closed",
    );
    expect(formatWebSocketCloseTrace({ code: 65536, wasClean: false })).toBe(
      "WebSocket: disconnected reason=closed",
    );
    expect(formatWebSocketCloseTrace({ code: 1e21, wasClean: false })).toBe(
      "WebSocket: disconnected reason=closed",
    );
    const leaky = {
      code: 4401,
      reason: "secret-session-token-should-never-appear",
      wasClean: false,
    } as CoLocatedSyncWebSocketCloseEvent;
    expect(formatWebSocketCloseTrace(leaky)).toBe(
      "WebSocket: disconnected reason=closed code=4401 clean=false",
    );
  });

  test("emits close code and open-failed traces while ignoring stale sockets and listener errors", async () => {
    const sockets: TraceWebSocket[] = [];
    const traces: string[] = [];
    let failNextOpen = false;
    const { closedCodes, runner } = createRunnerHarness({
      createWebSocket() {
        if (failNextOpen) {
          throw new Error("wss://api.example.test/events?ticket=secret-token");
        }
        const socket = new TraceWebSocket();
        sockets.push(socket);
        return socket;
      },
      onSyncTrace(message) {
        traces.push(message);
        if (traces.length === 1) {
          throw new Error("listener boom");
        }
      },
    });

    runner.applyStatus(
      makeStatus([
        { type: "connectWebSocket", url: "wss://api.example.test/events?t=1" },
      ]),
    );
    if (sockets[0]) sockets[0].emitSyncOnClose = true;
    runner.applyStatus(
      makeStatus([
        { type: "connectWebSocket", url: "wss://api.example.test/events?t=2" },
      ]),
    );
    // Synchronous and async close events from a superseded socket must not emit traces.
    sockets[0]?.emitClose({ code: 1000, wasClean: true });
    expect(traces).toEqual([]);
    expect(closedCodes).toEqual([]);

    // Active socket close emits trace (even if listener throws) and delivers syncOnWsClose.
    sockets[1]?.emitClose({ code: 1006, wasClean: false });
    await Promise.resolve();
    await Promise.resolve();
    expect(traces).toEqual([
      "WebSocket: disconnected reason=closed code=1006 clean=false",
    ]);
    expect(closedCodes).toEqual([1006]);

    // Constructor throw emits content-free open-failed trace without leaking URL/ticket.
    failNextOpen = true;
    runner.applyStatus(
      makeStatus([
        { type: "connectWebSocket", url: "wss://api.example.test/events?t=3" },
      ]),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(traces).toEqual([
      "WebSocket: disconnected reason=closed code=1006 clean=false",
      "WebSocket: connect failed reason=open-failed",
    ]);
    expect(traces.join("\n")).not.toContain("secret-token");
    expect(closedCodes).toEqual([1006, 1006]);

    // Close firing after runner.stop() is ignored.
    failNextOpen = false;
    runner.applyStatus(
      makeStatus([
        { type: "connectWebSocket", url: "wss://api.example.test/events?t=4" },
      ]),
    );
    runner.stop();
    sockets[2]?.emitClose({ code: 1001, wasClean: true });
    expect(traces).toHaveLength(2);
  });

  test("push event validator accepts string syncTrace payloads and rejects malformed ones", () => {
    expect(
      isCoLocatedRustEnginePushEvent({
        event: "syncTrace",
        message: "WebSocket: disconnected reason=closed code=1006 clean=false",
      }),
    ).toBe(true);
    expect(
      isCoLocatedRustEnginePushEvent({ event: "syncTrace", message: 42 }),
    ).toBe(false);
    expect(isCoLocatedRustEnginePushEvent({ event: "syncTrace" })).toBe(false);
  });
});
