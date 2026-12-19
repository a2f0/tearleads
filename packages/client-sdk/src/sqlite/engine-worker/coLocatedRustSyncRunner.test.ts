import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { realSqliteWasmBackend } from "./coLocatedEngine.testUtils";
import { dispatchEngineRequest } from "./coLocatedRustEngine.testUtils";
import {
  type CoLocatedSyncWebSocketLike,
  createCoLocatedRustEngineWorkerHost,
} from "./coLocatedRustEngineWorker";
import type { CoLocatedEngineOpenOptions } from "./protocol";

const ENGINE_WASM_PATH = resolve(
  import.meta.dir,
  "../../../../core/pkg/engine/tearleads_engine_wasm.wasm",
);

const TEST_OPEN_OPTIONS: CoLocatedEngineOpenOptions = {
  cipher: "chacha20",
  dbName: "rust-engine-sync-runner-test",
  key: "f".repeat(64),
  persistence: "memory",
  scopeKey: "scope-rust-sync-runner",
};

class MockSyncWebSocket implements CoLocatedSyncWebSocketLike {
  readyState = 0;
  readonly sent: Array<string | Uint8Array> = [];
  closedWith: { code?: number; reason?: string } | null = null;
  private readonly openListeners: Array<() => void> = [];
  private readonly messageListeners: Array<
    (event: { readonly data: unknown }) => void
  > = [];
  private readonly closeListeners: Array<
    (event: { readonly code?: number }) => void
  > = [];

  constructor(readonly url: string) {}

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
  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener:
      | (() => void)
      | ((event: { readonly data: unknown }) => void)
      | ((event: { readonly code?: number }) => void),
  ): void {
    if (type === "open") {
      this.openListeners.push(listener as () => void);
    } else if (type === "message") {
      this.messageListeners.push(
        listener as (event: { readonly data: unknown }) => void,
      );
    } else if (type === "close") {
      this.closeListeners.push(
        listener as (event: { readonly code?: number }) => void,
      );
    }
  }

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closedWith = {
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    };
  }

  emitOpen(): void {
    this.readyState = 1;
    for (const fn of this.openListeners) {
      fn();
    }
  }

  emitMessage(data: unknown): void {
    for (const fn of this.messageListeners) {
      fn({ data });
    }
  }
}

async function flushAsyncTicks(count = 10): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await Promise.resolve();
  }
}

describe("coLocatedRustSyncRunner (async fetch/WebSocket over real tearleads_engine_wasm.wasm)", () => {
  test("executes UI SQLite queries without blocking during in-flight async fetch, populates containers, declares WS interest, and aborts on close", async () => {
    const wasmBytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
    const invalidated: string[][] = [];
    const sockets: MockSyncWebSocket[] = [];
    const fetchedUrls: string[] = [];
    const abortedSignals: boolean[] = [];
    let resolveParentLane!: (resp: Response) => void;
    const deferredParentLane = new Promise<Response>((res) => {
      resolveParentLane = res;
    });

    const host = createCoLocatedRustEngineWorkerHost({
      backend: realSqliteWasmBackend,
      nowMs: () => 1_775_044_800_000,
      syncNetwork: {
        createWebSocket(url) {
          const sock = new MockSyncWebSocket(url);
          sockets.push(sock);
          return sock;
        },
        async fetchImpl(url, init) {
          fetchedUrls.push(url);
          init?.signal?.addEventListener("abort", () => {
            abortedSignals.push(true);
          });
          if (url.endsWith("/auth/ws-ticket")) {
            return new Response(JSON.stringify({ ticket: "runner-ticket-1" }), {
              headers: { "content-type": "application/json" },
              status: 200,
            });
          }
          if (url.endsWith("/containers/parent-lanes/query")) {
            return deferredParentLane;
          }
          if (url.endsWith("/containers/documents/query")) {
            // Keep document-lane fetch pending until close() to verify AbortController cancellation.
            return new Promise<Response>((_res, rej) => {
              init?.signal?.addEventListener("abort", () => {
                rej(new Error("aborted"));
              });
            });
          }
          return new Response("{}", { status: 200 });
        },
        onInvalidateSlices(keys) {
          invalidated.push([...keys]);
        },
      },
      wasmModule: wasmBytes,
    });

    try {
      expect(
        (
          await dispatchEngineRequest(host, {
            id: 1,
            method: "open",
            options: TEST_OPEN_OPTIONS,
          })
        ).ok,
      ).toBe(true);
      expect(
        (await dispatchEngineRequest(host, { id: 2, method: "migrateSchema" }))
          .ok,
      ).toBe(true);

      const started = await dispatchEngineRequest(host, {
        config: {
          apiOrigin: "https://api.tearleads.com",
          appKind: "documents",
          deviceId: "dev-runner-1",
          userId: "user-runner-1",
        },
        id: 3,
        method: "syncStart",
        session: {
          issuedAtMs: 1_775_044_800_000,
          token: "bearer-runner-tok",
          userId: "user-runner-1",
        },
      });
      expect(started.ok).toBe(true);
      await flushAsyncTicks();

      // Ticket resolved -> WS connected -> parent-lane fetch is now stalled mid-flight.
      expect(sockets).toHaveLength(1);
      expect(sockets[0]?.url).toBe(
        "wss://api.tearleads.com/events?ticket=runner-ticket-1",
      );
      expect(fetchedUrls).toEqual([
        "https://api.tearleads.com/auth/ws-ticket",
        "https://api.tearleads.com/containers/parent-lanes/query",
      ]);
      sockets[0]?.emitOpen();
      await flushAsyncTicks();

      // While parent-lane fetch is stalled over the network, local UI save/read/search execute immediately!
      const saved = await dispatchEngineRequest(host, {
        id: 4,
        method: "saveDocument",
        params: {
          documentKind: "note",
          localId: "doc-nonblocking",
          text: "Non-Blocking UI\n\nRuns immediately during async fetch.",
        },
      });
      expect(saved.ok).toBe(true);
      const search = await dispatchEngineRequest(host, {
        id: 5,
        method: "searchDocuments",
        query: "immediately",
      });
      expect(search.ok).toBe(true);
      if (!search.ok || search.payload.kind !== "searchResults") {
        throw new Error("expected searchResults");
      }
      expect(search.payload.localIds).toEqual(["doc-nonblocking"]);

      // Now resolve the deferred parent-lane fetch!
      resolveParentLane(
        new Response(
          JSON.stringify({
            results: [
              {
                laneId: "root",
                page: {
                  hasMore: false,
                  items: [
                    {
                      createdAt: "2026-04-01T00:00:00.000Z",
                      effectiveAccessLevel: "admin",
                      id: "ctr-synced-1",
                      metadataDocumentId: "meta-synced-1",
                      organizationId: "org-1",
                      parentId: null,
                      updatedAt: "2026-04-01T00:00:01.000Z",
                    },
                  ],
                  nextWatermark: {
                    id: "ctr-synced-1",
                    updatedAt: "2026-04-01T00:00:01.000Z",
                  },
                  tombstones: [],
                },
              },
            ],
          }),
          {
            headers: { "content-type": "application/json" },
            status: 200,
          },
        ),
      );
      await flushAsyncTicks(20);

      // Container persisted into SQLite, InvalidateSlices fired, and known_containers was sent over WS!
      const containers = await dispatchEngineRequest(host, {
        id: 6,
        method: "listContainers",
        organizationId: "org-1",
      });
      expect(containers.ok).toBe(true);
      if (!containers.ok || containers.payload.kind !== "containers") {
        throw new Error("expected containers");
      }
      expect(containers.payload.containers.map((c) => c.id)).toEqual([
        "ctr-synced-1",
      ]);
      expect(invalidated.some((s) => s.includes("containers"))).toBe(true);
      expect(sockets[0]?.sent).toHaveLength(1);
      const decl = JSON.parse(String(sockets[0]?.sent[0]));
      expect(decl.type).toBe("known_containers");
      expect(decl.containerIds).toEqual(["ctr-synced-1"]);

      // Acknowledge declaration -> realtimeState transitions to acknowledged.
      sockets[0]?.emitMessage(
        JSON.stringify({
          containerIds: ["ctr-synced-1"],
          declarationId: decl.declarationId,
          type: "known_containers_ack",
        }),
      );
      await flushAsyncTicks();

      const status = await dispatchEngineRequest(host, {
        id: 7,
        method: "syncStatus",
      });
      expect(status.ok).toBe(true);
      if (!status.ok || status.payload.kind !== "syncStatus") {
        throw new Error("expected syncStatus");
      }
      expect(status.payload.status.realtimeState).toBe("acknowledged");
      expect(status.payload.status.treeReady).toBe(true);

      // Closing the worker aborts the pending document-lane fetch and closes the WebSocket.
      expect(
        (await dispatchEngineRequest(host, { id: 8, method: "close" })).ok,
      ).toBe(true);
      expect(abortedSignals.length).toBeGreaterThanOrEqual(1);
      expect(sockets[0]?.closedWith?.code).toBe(1000);
    } finally {
      host.dispose();
    }
  });

  test("rejects oversized HTTP content-length responses without buffering and schedules backoff", async () => {
    const wasmBytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
    const statusHistory: Array<{
      readonly pendingHttpRequestId: number | null;
      readonly effects: ReadonlyArray<{ readonly type: string }>;
    }> = [];
    const host = createCoLocatedRustEngineWorkerHost({
      backend: realSqliteWasmBackend,
      nowMs: () => 1_750_000_000_000,
      syncNetwork: {
        createWebSocket: (url) => new MockSyncWebSocket(url),
        fetchImpl: async () =>
          new Response("tiny", {
            headers: { "content-length": String(32 * 1024 * 1024) },
            status: 200,
          }),
        onSyncStatus(status) {
          statusHistory.push(status);
        },
        clearTimeoutImpl: (id) => clearTimeout(id),
        setTimeoutImpl: () => setTimeout(() => {}, 60_000),
      },
      wasmModule: wasmBytes,
    });
    try {
      expect(
        (
          await dispatchEngineRequest(host, {
            id: 1,
            method: "open",
            options: TEST_OPEN_OPTIONS,
          })
        ).ok,
      ).toBe(true);
      expect(
        (await dispatchEngineRequest(host, { id: 2, method: "migrateSchema" }))
          .ok,
      ).toBe(true);
      expect(
        (
          await dispatchEngineRequest(host, {
            config: {
              apiOrigin: "https://api.example.test",
              deviceId: "dev-oversized",
              userId: "user-oversized",
            },
            id: 3,
            method: "syncStart",
            session: {
              issuedAtMs: 1_750_000_000_000,
              token: "tok-oversized",
              userId: "user-oversized",
            },
          })
        ).ok,
      ).toBe(true);
      await flushAsyncTicks(20);
      const after = await dispatchEngineRequest(host, {
        id: 4,
        method: "syncStatus",
      });
      expect(after.ok).toBe(true);
      if (!after.ok || after.payload.kind !== "syncStatus") {
        throw new Error("expected syncStatus");
      }
      expect(after.payload.status.pendingHttpRequestId).toBeNull();
      // Every retry would break the same limit, so it needs attention.
      expect(after.payload.status.primaryAttention).toBe("server_rejected");
      expect(
        statusHistory.some((s) =>
          s.effects.some((e) => e.type === "scheduleTimer"),
        ),
      ).toBe(true);
    } finally {
      host.dispose();
    }
  });

  test("syncLogout aborts in-flight crawl fetch and unexpected binary WS frame closes with 1003", async () => {
    const wasmBytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
    const sockets: MockSyncWebSocket[] = [];
    const syncErrors: Error[] = [];
    const abortedUrls: string[] = [];
    const fetchedUrls: string[] = [];
    const host = createCoLocatedRustEngineWorkerHost({
      backend: realSqliteWasmBackend,
      nowMs: () => 1_750_000_000_000,
      syncNetwork: {
        createWebSocket(url) {
          const ws = new MockSyncWebSocket(url);
          sockets.push(ws);
          return ws;
        },
        fetchImpl(url, init) {
          fetchedUrls.push(url);
          return new Promise<Response>((resolve, reject) => {
            if (url.endsWith("/auth/logout")) {
              resolve(new Response("{}", { status: 200 }));
              return;
            }
            init?.signal?.addEventListener("abort", () => {
              abortedUrls.push(url);
              reject(new Error("aborted"));
            });
          });
        },
        onSyncError(err) {
          syncErrors.push(err);
        },
      },
      wasmModule: wasmBytes,
    });
    try {
      expect(
        (
          await dispatchEngineRequest(host, {
            id: 1,
            method: "open",
            options: TEST_OPEN_OPTIONS,
          })
        ).ok,
      ).toBe(true);
      expect(
        (await dispatchEngineRequest(host, { id: 2, method: "migrateSchema" }))
          .ok,
      ).toBe(true);
      expect(
        (
          await dispatchEngineRequest(host, {
            config: {
              apiOrigin: "https://api.example.test",
              deviceId: "dev-bin",
              userId: "user-bin",
            },
            id: 3,
            method: "syncStart",
            session: {
              issuedAtMs: 1_750_000_000_000,
              loginWsTicket: {
                issuedAtMs: 1_750_000_000_000,
                ticket: "t-bin",
              },
              token: "tok-bin",
              userId: "user-bin",
            },
          })
        ).ok,
      ).toBe(true);
      await flushAsyncTicks();

      // Deliver unexpected binary WebSocket frame -> closes with 1003 and reports error.
      sockets[0]?.emitOpen();
      await flushAsyncTicks();
      sockets[0]?.emitMessage(new Uint8Array([1, 2, 3]));
      expect(sockets[0]?.closedWith?.code).toBe(1003);
      expect(syncErrors.length).toBe(1);

      // syncLogout aborts the stalled crawl fetch immediately and dispatches POST /auth/logout.
      const loggedOut = await dispatchEngineRequest(host, {
        id: 4,
        method: "syncLogout",
      });
      expect(loggedOut.ok).toBe(true);
      await flushAsyncTicks();
      expect(
        abortedUrls.some((u) => u.includes("/containers/parent-lanes/query")),
      ).toBe(true);
      expect(fetchedUrls.some((u) => u.endsWith("/auth/logout"))).toBe(true);
    } finally {
      host.dispose();
    }
  });
});
