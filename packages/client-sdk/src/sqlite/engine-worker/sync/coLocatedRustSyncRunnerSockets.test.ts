import { expect, test } from "bun:test";
import type {
  EngineWasmHostEffect,
  EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import { CoLocatedRustSyncEffectRunner } from "../coLocatedRustSyncRunner";
import type {
  CoLocatedRustSyncEngine,
  CoLocatedSyncWebSocketLike,
} from "./coLocatedRustSyncTypes";

function statusWith(...effects: EngineWasmHostEffect[]): EngineWasmSyncStatus {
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
    rootListingConfirmed: false,
    rootListingConfirmedAt: null,
    rootRefreshInProgress: false,
    treeReady: false,
  };
}

class FakeSocket implements CoLocatedSyncWebSocketLike {
  readonly readyState = 1;
  private readonly listeners = new Map<string, (event: never) => void>();

  addEventListener(type: string, listener: (event: never) => void): void {
    this.listeners.set(type, listener);
  }

  emit(type: "open" | "message" | "close", event: object = {}): void {
    this.listeners.get(type)?.(event as never);
  }

  close(): void {}
  send(): void {}
}

/** A runner whose engine calls wait in a queue until the test runs them. */
function queuedRunner() {
  const calls: string[] = [];
  const queue: (() => Promise<unknown>)[] = [];
  const sockets: FakeSocket[] = [];
  let refuseSockets = false;
  const engine = {
    syncOnWsClose: (code?: number) => {
      calls.push(`close ${code}`);
      return statusWith();
    },
    syncOnWsFrame: (text: string) => {
      calls.push(`frame ${text}`);
      return statusWith();
    },
    syncOnWsOpen: () => {
      calls.push("open");
      return statusWith();
    },
  } as Partial<CoLocatedRustSyncEngine> as CoLocatedRustSyncEngine;
  const runner = new CoLocatedRustSyncEffectRunner(
    {
      runSerializedSyncCallback: async (fn) => {
        queue.push(async () => fn(engine));
      },
    },
    {
      createWebSocket: () => {
        if (refuseSockets) throw new Error("no more sockets");
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
    },
  );
  return {
    calls,
    connect: () =>
      runner.applyStatus(
        statusWith({ type: "connectWebSocket", url: "wss://api.example.test" }),
      ),
    refuseSockets(refuse: boolean) {
      refuseSockets = refuse;
    },
    async runQueue() {
      for (const run of queue.splice(0)) await run();
    },
    socket: (index: number) => {
      const socket = sockets[index];
      if (!socket) throw new Error(`socket ${index} was not opened`);
      return socket;
    },
  };
}

test("events of a replaced socket never reach the engine, even if already queued", async () => {
  const { calls, connect, runQueue, socket } = queuedRunner();
  connect();
  socket(0).emit("open");
  socket(0).emit("message", { data: "old" });
  socket(0).emit("close", { code: 1000 });
  // The engine asks for a new connection before the queued events run.
  connect();
  await runQueue();
  expect(calls).toEqual([]);

  socket(1).emit("open");
  socket(1).emit("message", { data: "new" });
  socket(1).emit("close", { code: 1006 });
  await runQueue();
  expect(calls).toEqual(["open", "frame new", "close 1006"]);
});

test("a socket that could not open fails only its own attempt", async () => {
  const { calls, connect, refuseSockets, runQueue, socket } = queuedRunner();
  refuseSockets(true);
  connect();
  await runQueue();
  expect(calls).toEqual(["close 1006"]);

  connect();
  refuseSockets(false);
  // This attempt replaces the failed one before its failure is delivered.
  connect();
  socket(0).emit("open");
  await runQueue();
  expect(calls).toEqual(["close 1006", "open"]);
});
