import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { readEngineWasm } from "@tearleads/test-utils";
import { createCoLocatedRustEngineWorkerHost } from "../coLocatedRustEngineWorker";
import type { CoLocatedSyncWebSocketLike } from "../coLocatedRustSyncRunner";
import type { CoLocatedEngineOpenOptions } from "../protocol";
import { realSqliteWasmBackend } from "../tests/coLocatedEngine.testUtils";
import {
  dispatchEngineRequest,
  engineAccepts,
} from "../tests/coLocatedRustEngine.testUtils";

const ENGINE_WASM_PATH = resolve(
  import.meta.dir,
  "../../../../../core/pkg/engine/tearleads_engine_wasm.wasm",
);

const NOW_MS = 1_750_000_000_000;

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

type WorkerHost = ReturnType<typeof createCoLocatedRustEngineWorkerHost>;
type WorkerRequest = Parameters<typeof dispatchEngineRequest>[1];
type SyncNetwork = NonNullable<
  Parameters<typeof createCoLocatedRustEngineWorkerHost>[0]["syncNetwork"]
>;

async function expectOk(
  host: WorkerHost,
  request: WorkerRequest,
): Promise<void> {
  expect(await engineAccepts(host, request)).toBe(true);
}

/** Runs `use` with a host whose database is open, and disposes the host. */
async function withOpenHost(
  syncNetwork: Omit<SyncNetwork, "createWebSocket">,
  use: (host: WorkerHost) => Promise<void>,
): Promise<void> {
  const host = createCoLocatedRustEngineWorkerHost({
    backend: realSqliteWasmBackend,
    nowMs: () => NOW_MS,
    syncNetwork: {
      createWebSocket: () => new SilentWebSocket(),
      ...syncNetwork,
    },
    wasmModule: readEngineWasm(ENGINE_WASM_PATH),
  });
  try {
    await expectOk(host, { id: 1, method: "open", options: TEST_OPEN_OPTIONS });
    await expectOk(host, { id: 2, method: "migrateSchema" });
    await use(host);
  } finally {
    host.dispose();
  }
}

function startRequest(name: string, n: number) {
  return {
    config: {
      apiOrigin: "https://api.example.test",
      deviceId: `dev-${name}`,
      userId: `user-${name}`,
    },
    method: "syncStart" as const,
    session: {
      issuedAtMs: NOW_MS,
      loginWsTicket: { issuedAtMs: NOW_MS, ticket: `t-${n}` },
      token: `tok-${n}`,
      userId: `user-${name}`,
    },
  };
}

async function syncStatusOf(host: WorkerHost, id: number) {
  const response = await dispatchEngineRequest(host, {
    id,
    method: "syncStatus",
  });
  if (!response.ok || response.payload.kind !== "syncStatus") {
    throw new Error("expected syncStatus");
  }
  return response.payload.status;
}

async function flushAsyncTicks(count = 10): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await Promise.resolve();
  }
}

describe("coLocatedRustSyncRunner generation safety, callback isolation, and fetch timeout", () => {
  test("consecutive syncStart calls: stale fetch rejection never deletes new generation AbortController", async () => {
    const signals: AbortSignal[] = [];
    let rejectFirstFetch!: (err: Error) => void;
    let callCount = 0;
    await withOpenHost(
      {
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
      async (host) => {
        const syncStartReq = startRequest("gen", 1);
        await expectOk(host, { ...syncStartReq, id: 3 });
        expect(signals).toHaveLength(1);
        expect(signals[0]?.aborted).toBe(false);

        // Same-config syncStart reuses the active runtime without aborting fetch #1.
        await expectOk(host, { ...syncStartReq, id: 4 });
        expect(signals).toHaveLength(1);
        expect(signals[0]?.aborted).toBe(false);

        // Re-starting sync with a different config aborts fetch #1 and starts a
        // new generation's requestId=1 fetch #2.
        await expectOk(host, {
          ...syncStartReq,
          config: { ...syncStartReq.config, deviceId: "dev-gen-2" },
          id: 5,
        });
        expect(signals).toHaveLength(2);
        expect(signals[0]?.aborted).toBe(true);
        expect(signals[1]?.aborted).toBe(false);

        // Now fetch #1 finally rejects asynchronously -> MUST NOT delete fetch #2's controller!
        rejectFirstFetch(new Error("stale abort"));
        await flushAsyncTicks();

        // Closing the worker MUST still abort fetch #2!
        await expectOk(host, { id: 6, method: "close" });
        expect(signals[1]?.aborted).toBe(true);
      },
    );
  });

  test("throwing onSyncStatus, onInvalidateSlices, and onSyncError never stalls effects or poisons worker queue", async () => {
    let fetchCount = 0;
    await withOpenHost(
      {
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
      async (host) => {
        // syncStart succeeds AND executes sendHttp even though onSyncStatus and onSyncError throw!
        await expectOk(host, { ...startRequest("throw", 2), id: 3 });
        await flushAsyncTicks(20);
        expect(fetchCount).toBe(1);

        // Subsequent worker commands MUST still resolve (queue was NOT poisoned).
        const status = await syncStatusOf(host, 4);
        expect(status.treeReady).toBe(true);
        await expectOk(host, { id: 5, method: "version" });
        await expectOk(host, { id: 6, method: "close" });
      },
    );
  });

  test("hung sync fetch times out via httpTimeoutMs and frees the HTTP slot", async () => {
    await withOpenHost(
      {
        fetchImpl(_url, init) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new Error("aborted by timeout"));
            });
          });
        },
        httpTimeoutMs: 15,
      },
      async (host) => {
        await expectOk(host, { ...startRequest("timeout", 3), id: 3 });
        await new Promise((resolve) => setTimeout(resolve, 40));
        const status = await syncStatusOf(host, 4);
        expect(status.pendingHttpRequestId).toBeNull();
        // Nothing refused the request, so sync retries without raising an error.
        expect(status.primaryAttention).toBeNull();
        expect(Object.values(status.lastLaneErrors ?? {}).join()).toContain(
          "timed out",
        );
      },
    );
  });
});
