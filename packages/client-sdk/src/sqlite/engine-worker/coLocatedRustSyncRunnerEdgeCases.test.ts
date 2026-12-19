import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { realSqliteWasmBackend } from "./coLocatedEngine.testUtils";
import { dispatchEngineRequest } from "./coLocatedRustEngine.testUtils";
import { createCoLocatedRustEngineWorkerHost } from "./coLocatedRustEngineWorker";
import type { CoLocatedSyncWebSocketLike } from "./coLocatedRustSyncRunner";
import type { CoLocatedEngineOpenOptions } from "./protocol";

const ENGINE_WASM_PATH = resolve(
  import.meta.dir,
  "../../../../core/pkg/engine/tearleads_engine_wasm.wasm",
);

const TEST_OPEN_OPTIONS: CoLocatedEngineOpenOptions = {
  cipher: "chacha20",
  dbName: "rust-sync-edge-test",
  key: "c".repeat(64),
  persistence: "memory",
  scopeKey: "scope-rust-sync-edge",
};

class SilentWebSocket implements CoLocatedSyncWebSocketLike {
  readyState = 0;
  addEventListener(): void {}
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
}

async function flushAsyncTicks(count = 10): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await Promise.resolve();
  }
}

describe("coLocatedRustSyncRunner generation safety, callback isolation, and fetch timeout", () => {
  test("consecutive syncStart calls: stale fetch rejection never deletes new generation AbortController", async () => {
    const wasmBytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
    const signals: AbortSignal[] = [];
    let rejectFirstFetch!: (err: Error) => void;
    let callCount = 0;
    const host = createCoLocatedRustEngineWorkerHost({
      backend: realSqliteWasmBackend,
      nowMs: () => 1_750_000_000_000,
      syncNetwork: {
        createWebSocket: () => new SilentWebSocket(),
        fetchImpl(_url, init) {
          callCount += 1;
          if (init?.signal) {
            signals.push(init.signal);
          }
          if (callCount === 1) {
            // Defer rejection until AFTER syncStart #2 has registered its own requestId=1 controller!
            return new Promise<Response>((_resolve, reject) => {
              rejectFirstFetch = reject;
            });
          }
          return new Promise<Response>(() => {});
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

      const syncStartReq = {
        config: {
          apiOrigin: "https://api.example.test",
          deviceId: "dev-gen",
          userId: "user-gen",
        },
        method: "syncStart" as const,
        session: {
          issuedAtMs: 1_750_000_000_000,
          loginWsTicket: { issuedAtMs: 1_750_000_000_000, ticket: "t-1" },
          token: "tok-1",
          userId: "user-gen",
        },
      };
      expect(
        (await dispatchEngineRequest(host, { ...syncStartReq, id: 3 })).ok,
      ).toBe(true);
      expect(signals).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(false);

      // Same-config syncStart reuses the active runtime without aborting fetch #1.
      expect(
        (await dispatchEngineRequest(host, { ...syncStartReq, id: 4 })).ok,
      ).toBe(true);
      expect(signals).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(false);

      // Re-starting sync with a different config aborts fetch #1 and starts a
      // new generation's requestId=1 fetch #2.
      expect(
        (
          await dispatchEngineRequest(host, {
            ...syncStartReq,
            config: {
              ...syncStartReq.config,
              deviceId: "dev-gen-2",
            },
            id: 5,
          })
        ).ok,
      ).toBe(true);
      expect(signals).toHaveLength(2);
      expect(signals[0]?.aborted).toBe(true);
      expect(signals[1]?.aborted).toBe(false);

      // Now fetch #1 finally rejects asynchronously -> MUST NOT delete fetch #2's controller!
      rejectFirstFetch(new Error("stale abort"));
      await flushAsyncTicks();

      // Closing the worker MUST still abort fetch #2!
      expect(
        (await dispatchEngineRequest(host, { id: 6, method: "close" })).ok,
      ).toBe(true);
      expect(signals[1]?.aborted).toBe(true);
    } finally {
      host.dispose();
    }
  });

  test("throwing onSyncStatus, onInvalidateSlices, and onSyncError never stalls effects or poisons worker queue", async () => {
    const wasmBytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
    let fetchCount = 0;
    const host = createCoLocatedRustEngineWorkerHost({
      backend: realSqliteWasmBackend,
      nowMs: () => 1_750_000_000_000,
      syncNetwork: {
        createWebSocket: () => new SilentWebSocket(),
        fetchImpl: async () => {
          fetchCount += 1;
          return new Response(
            JSON.stringify({
              results: [
                {
                  laneId: "root",
                  page: {
                    hasMore: false,
                    items: [],
                    nextWatermark: null,
                    tombstones: [],
                  },
                },
              ],
            }),
            { headers: { "content-type": "application/json" }, status: 200 },
          );
        },
        onInvalidateSlices() {
          throw new Error("boom in onInvalidateSlices");
        },
        onSyncError() {
          throw new Error("boom in onSyncError");
        },
        onSyncStatus() {
          throw new Error("boom in onSyncStatus");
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
      // syncStart succeeds AND executes sendHttp even though onSyncStatus and onSyncError throw!
      expect(
        (
          await dispatchEngineRequest(host, {
            config: {
              apiOrigin: "https://api.example.test",
              deviceId: "dev-throw",
              userId: "user-throw",
            },
            id: 3,
            method: "syncStart",
            session: {
              issuedAtMs: 1_750_000_000_000,
              loginWsTicket: { issuedAtMs: 1_750_000_000_000, ticket: "t-2" },
              token: "tok-2",
              userId: "user-throw",
            },
          })
        ).ok,
      ).toBe(true);
      await flushAsyncTicks(20);
      expect(fetchCount).toBe(1);

      // Subsequent worker commands MUST still resolve (queue was NOT poisoned).
      const status = await dispatchEngineRequest(host, {
        id: 4,
        method: "syncStatus",
      });
      expect(status.ok).toBe(true);
      if (!status.ok || status.payload.kind !== "syncStatus") {
        throw new Error("expected syncStatus");
      }
      expect(status.payload.status.treeReady).toBe(true);
      expect(
        (await dispatchEngineRequest(host, { id: 5, method: "version" })).ok,
      ).toBe(true);
      expect(
        (await dispatchEngineRequest(host, { id: 6, method: "close" })).ok,
      ).toBe(true);
    } finally {
      host.dispose();
    }
  });

  test("hung sync fetch times out via httpTimeoutMs and frees the HTTP slot", async () => {
    const wasmBytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
    const host = createCoLocatedRustEngineWorkerHost({
      backend: realSqliteWasmBackend,
      nowMs: () => 1_750_000_000_000,
      syncNetwork: {
        createWebSocket: () => new SilentWebSocket(),
        fetchImpl(_url, init) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new Error("aborted by timeout"));
            });
          });
        },
        httpTimeoutMs: 15,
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
              deviceId: "dev-timeout",
              userId: "user-timeout",
            },
            id: 3,
            method: "syncStart",
            session: {
              issuedAtMs: 1_750_000_000_000,
              loginWsTicket: { issuedAtMs: 1_750_000_000_000, ticket: "t-3" },
              token: "tok-3",
              userId: "user-timeout",
            },
          })
        ).ok,
      ).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 40));
      const status = await dispatchEngineRequest(host, {
        id: 4,
        method: "syncStatus",
      });
      expect(status.ok).toBe(true);
      if (!status.ok || status.payload.kind !== "syncStatus") {
        throw new Error("expected syncStatus");
      }
      expect(status.payload.status.pendingHttpRequestId).toBeNull();
      // Nothing refused the request, so sync retries without raising an error.
      expect(status.payload.status.primaryAttention).toBeNull();
      expect(
        Object.values(status.payload.status.lastLaneErrors ?? {}).join(),
      ).toContain("timed out");
    } finally {
      host.dispose();
    }
  });
});
