import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  realSqliteWasmBackend,
  TestLockManager,
  waitUntil,
} from "../sqlite/engine-worker/coLocatedEngine.testUtils";
import type {
  CoLocatedRustBroadcastChannel,
  CoLocatedRustCrossTabMessage,
} from "../sqlite/engine-worker/coLocatedRustCrossTab";
import {
  type CoLocatedRustDedicatedWorker,
  createCoLocatedRustEngineCoordinator,
} from "../sqlite/engine-worker/coLocatedRustEngineCoordinator";
import type {
  CoLocatedRustEngineRequest,
  CoLocatedRustEngineWorkerMessage,
} from "../sqlite/engine-worker/coLocatedRustEngineProtocol";
import {
  createCoLocatedRustEngineWorkerHost,
  createInMemoryEngineBlobStore,
} from "../sqlite/engine-worker/coLocatedRustEngineWorker";
import type { CoLocatedSyncWebSocketLike } from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import type { CoLocatedEngineOpenOptions } from "../sqlite/engine-worker/protocol";
import { createEngineClient, createWorkerEngineTransport } from "./index";

const ENGINE_WASM_PATH = resolve(
  import.meta.dir,
  "../../../core/pkg/engine/tearleads_engine_wasm.wasm",
);

class TestBroadcastHub {
  private readonly channels = new Map<string, Set<TestChannelEndpoint>>();
  create(name: string): TestChannelEndpoint {
    const endpoint = new TestChannelEndpoint(name, this);
    const group = this.channels.get(name) ?? new Set();
    group.add(endpoint);
    this.channels.set(name, group);
    return endpoint;
  }
  broadcast(
    name: string,
    sender: TestChannelEndpoint,
    message: CoLocatedRustCrossTabMessage,
  ): void {
    for (const target of this.channels.get(name) ?? []) {
      if (target !== sender) target.deliver(message);
    }
  }
  remove(name: string, endpoint: TestChannelEndpoint): void {
    this.channels.get(name)?.delete(endpoint);
  }
}

class TestChannelEndpoint implements CoLocatedRustBroadcastChannel {
  private closed = false;
  private readonly listeners = new Set<(e: MessageEvent<unknown>) => void>();
  constructor(
    private readonly name: string,
    private readonly hub: TestBroadcastHub,
  ) {}
  addEventListener(
    _t: "message",
    fn: (e: MessageEvent<unknown>) => void,
  ): void {
    this.listeners.add(fn);
  }
  removeEventListener(
    _t: "message",
    fn: (e: MessageEvent<unknown>) => void,
  ): void {
    this.listeners.delete(fn);
  }
  postMessage(message: CoLocatedRustCrossTabMessage): void {
    if (!this.closed) this.hub.broadcast(this.name, this, message);
  }
  deliver(message: CoLocatedRustCrossTabMessage): void {
    if (this.closed) return;
    queueMicrotask(() => {
      if (this.closed) return;
      const event = new MessageEvent("message", { data: message });
      for (const listener of this.listeners) listener(event);
    });
  }
  close(): void {
    this.closed = true;
    this.listeners.clear();
    this.hub.remove(this.name, this);
  }
}

class StubWorkerSocket implements CoLocatedSyncWebSocketLike {
  readyState = 1;
  private readonly openListeners = new Set<() => void>();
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
  addEventListener(type: string, listener: unknown): void {
    if (type === "open" && typeof listener === "function") {
      const fn = listener as () => void;
      this.openListeners.add(fn);
      queueMicrotask(() => {
        if (this.readyState === 1) {
          for (const cb of this.openListeners) cb();
        }
      });
    }
  }
  send(): void {}
  close(): void {
    this.readyState = 3;
    this.openListeners.clear();
  }
}

class InProcessWorker implements CoLocatedRustDedicatedWorker {
  private terminated = false;
  private readonly detach: () => void;
  private readonly toWorker = new Set<(e: MessageEvent<unknown>) => void>();
  private readonly fromWorker = new Set<(e: MessageEvent<unknown>) => void>();
  readonly snapshotCallsBySlice = new Map<string, number>();

  constructor(
    wasmModule: WebAssembly.Module,
    fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>,
  ) {
    const postFromWorker = (msg: CoLocatedRustEngineWorkerMessage) => {
      if (this.terminated) return;
      queueMicrotask(() => {
        if (this.terminated) return;
        const ev = new MessageEvent("message", { data: msg });
        for (const fn of this.fromWorker) fn(ev);
      });
    };
    const host = createCoLocatedRustEngineWorkerHost({
      backend: realSqliteWasmBackend,
      blobs: createInMemoryEngineBlobStore(),
      runtimePeerSeed: "engine-client-worker-test-seed",
      syncNetwork: {
        createWebSocket: () => new StubWorkerSocket(),
        ...(fetchImpl ? { fetchImpl } : {}),
        onInvalidateSlices: (sliceKeys) =>
          postFromWorker({ event: "invalidateSlices", sliceKeys }),
        onSyncError: (error) =>
          postFromWorker({ event: "syncError", message: error.message }),
        onSyncStatus: (status) =>
          postFromWorker({ event: "syncStatus", status }),
      },
      wasmModule,
    });
    this.detach = host.attach({
      addEventListener: (_t, fn) => {
        this.toWorker.add(fn);
      },
      postMessage: postFromWorker,
      removeEventListener: (_t, fn) => {
        this.toWorker.delete(fn);
      },
    });
  }

  postMessage(message: CoLocatedRustEngineRequest): void {
    if (this.terminated) return;
    if (message.method === "getSliceSnapshot") {
      this.snapshotCallsBySlice.set(
        message.slice,
        (this.snapshotCallsBySlice.get(message.slice) ?? 0) + 1,
      );
    }
    queueMicrotask(() => {
      if (this.terminated) return;
      const ev = new MessageEvent("message", { data: message });
      for (const fn of this.toWorker) fn(ev);
    });
  }

  addEventListener(
    type: "message" | "error",
    listener: (event: MessageEvent<unknown>) => void,
  ): void {
    if (type === "message") this.fromWorker.add(listener);
  }

  removeEventListener(
    type: "message" | "error",
    listener: (event: MessageEvent<unknown>) => void,
  ): void {
    if (type === "message") this.fromWorker.delete(listener);
  }

  terminate(): void {
    if (this.terminated) return;
    this.terminated = true;
    this.detach();
    this.toWorker.clear();
    this.fromWorker.clear();
  }
}

describe("createEngineClient with multi-tab WorkerEngineTransport", () => {
  test("propagates extra domain commands and ViewModel slice invalidations across tabs", async () => {
    const wasmModule = new WebAssembly.Module(await readFile(ENGINE_WASM_PATH));
    const locks = new TestLockManager();
    const hub = new TestBroadcastHub();
    const openOptions: CoLocatedEngineOpenOptions = {
      cipher: "chacha20",
      dbName: "engine-client-xtab-test",
      key: "test-key-32-chars-minimum-length",
      persistence: "memory",
      scopeKey: "scope-xtab",
    };

    const leaderWorkers: InProcessWorker[] = [];
    const mockFetch = (url: string): Promise<Response> => {
      if (url.endsWith("/auth/ws-ticket")) {
        return Promise.resolve(
          new Response(JSON.stringify({ ticket: "xtab-ticket-1" }), {
            headers: { "content-type": "application/json" },
            status: 200,
          }),
        );
      }
      if (url.endsWith("/containers/parent-lanes/query")) {
        return Promise.resolve(
          new Response(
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
            {
              headers: { "content-type": "application/json" },
              status: 200,
            },
          ),
        );
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    };
    const coordA = createCoLocatedRustEngineCoordinator({
      createBroadcastChannel: (name) => hub.create(name),
      createWorker: () => {
        const worker = new InProcessWorker(wasmModule, mockFetch);
        leaderWorkers.push(worker);
        return worker;
      },
      locks,
      openOptions,
      tabId: "tab-leader",
    });
    const coordB = createCoLocatedRustEngineCoordinator({
      createBroadcastChannel: (name) => hub.create(name),
      createWorker: () => new InProcessWorker(wasmModule, mockFetch),
      locks,
      openOptions,
      tabId: "tab-follower",
    });

    const clientA = createEngineClient(
      createWorkerEngineTransport(coordA, { closeCoordinatorOnClose: true }),
    );
    const clientB = createEngineClient(
      createWorkerEngineTransport(coordB, { closeCoordinatorOnClose: true }),
    );

    try {
      coordA.start();
      await waitUntil(() => coordA.getState().status === "leader");
      coordB.start();
      await waitUntil(() => {
        const st = coordB.getState();
        return st.status === "follower" && st.leaderId === "tab-leader";
      });

      let tabAExplorerUpdates = 0;
      let tabAOrgUpdates = 0;
      let tabACalendarUpdates = 0;

      const unsubExplorer = clientA.subscribe(
        "explorer",
        () => {
          tabAExplorerUpdates += 1;
        },
        { containerId: "ctr-xtab" },
      );
      const unsubOrg = clientA.subscribe("org-manager", () => {
        tabAOrgUpdates += 1;
      });
      const unsubCal = clientA.subscribe("calendar", () => {
        tabACalendarUpdates += 1;
      });

      await waitUntil(
        () =>
          clientA.getSnapshot("explorer", { containerId: "ctr-xtab" })
            .status === "ready" &&
          clientA.getSnapshot("org-manager").status === "ready" &&
          clientA.getSnapshot("calendar").status === "ready",
      );

      // Follower Tab B executes mutations over BroadcastChannel -> Leader Worker.
      await clientB.dispatch({
        method: "upsertContainer",
        params: {
          displayName: "Shared Folder",
          id: "ctr-xtab",
          organizationId: "org-xtab",
        },
      });
      await clientB.dispatch({
        method: "saveDocument",
        params: {
          containerId: "ctr-xtab",
          documentKind: "note",
          fields: { title: "Cross-Tab Note" },
          localId: "doc-xtab-1",
          organizationId: "org-xtab",
          text: "Synced through Rust engine worker",
        },
      });
      const pauseRes = await clientB.dispatch({
        method: "setOrgSyncPause",
        organizationId: "org-xtab",
        paused: true,
      });
      expect(pauseRes).toEqual({
        kind: "orgSyncPauseUpdated",
        organizationId: "org-xtab",
        paused: true,
        pausedCount: 1,
      });

      // Leader Tab A receives live ViewModel refreshes without waking calendar.
      await waitUntil(() => {
        const exp = clientA.getSnapshot("explorer", {
          containerId: "ctr-xtab",
        });
        const org = clientA.getSnapshot("org-manager");
        return (
          exp.status === "ready" &&
          exp.state.containers.length === 1 &&
          exp.state.documents.length === 1 &&
          org.status === "ready" &&
          org.state.pausedOrganizationIds.includes("org-xtab")
        );
      });
      expect(tabAExplorerUpdates).toBeGreaterThanOrEqual(2);
      expect(tabAOrgUpdates).toBeGreaterThanOrEqual(2);
      expect(tabACalendarUpdates).toBe(1);
      // Plain note save MUST NOT over-fetch calendar snapshots from the worker!
      expect(leaderWorkers[0]?.snapshotCallsBySlice.get("calendar")).toBe(1);

      // Background worker sync callbacks invalidate runtime across both tabs.
      const unsubRuntimeB = clientB.subscribe("runtime", () => {});
      await waitUntil(() => clientB.getSnapshot("runtime").status === "ready");
      await clientA.dispatch({
        config: {
          apiOrigin: "https://api.example.test",
          deviceId: "dev-xtab",
          userId: "user-xtab",
        },
        initialCrawl: true,
        method: "syncStart",
        session: {
          issuedAtMs: Date.now(),
          token: "tok-xtab",
          userId: "user-xtab",
        },
      });
      await waitUntil(() => {
        const snap = clientB.getSnapshot("runtime");
        return (
          snap.status === "ready" &&
          snap.state.authenticated &&
          snap.state.treeReady
        );
      });
      unsubRuntimeB();

      // Follower Tab B reads document-session slice & revisions directly.
      const docSlice = await clientB.refreshSlice("document-session", {
        localId: "doc-xtab-1",
      });
      expect(docSlice.state.document?.text).toBe(
        "Synced through Rust engine worker",
      );
      expect(docSlice.state.containerIds).toEqual(["ctr-xtab"]);

      const revisions = await clientB.getRevisions();
      expect(revisions).toHaveLength(10);

      // Extra command round-trip: deleteDocument cleans up and invalidates Tab A.
      const deleted = await clientB.dispatch({
        force: true,
        localId: "doc-xtab-1",
        method: "deleteDocument",
      });
      expect(deleted.kind).toBe("documentDeleted");
      await waitUntil(() => {
        const exp = clientA.getSnapshot("explorer", {
          containerId: "ctr-xtab",
        });
        return exp.status === "ready" && exp.state.documents.length === 0;
      });

      unsubExplorer();
      unsubOrg();
      unsubCal();
    } finally {
      await clientB.close();
      await clientA.close();
    }
  });

  test("default closeCoordinatorOnClose: false keeps shared coordinator open and unsubscribes only the closed client", async () => {
    const wasmModule = new WebAssembly.Module(await readFile(ENGINE_WASM_PATH));
    const locks = new TestLockManager();
    const hub = new TestBroadcastHub();
    const coord = createCoLocatedRustEngineCoordinator({
      createBroadcastChannel: (name) => hub.create(name),
      createWorker: () => new InProcessWorker(wasmModule),
      locks,
      openOptions: {
        cipher: "chacha20",
        dbName: "engine-client-shared-coord-test",
        key: "test-key-32-chars-minimum-length",
        persistence: "memory",
        scopeKey: "scope-shared",
      },
      tabId: "tab-shared",
    });

    const transientClient = createEngineClient(
      createWorkerEngineTransport(coord),
    );
    const durableClient = createEngineClient(
      createWorkerEngineTransport(coord),
    );
    try {
      coord.start();
      await waitUntil(() => coord.getState().status === "leader");

      let transientNotifies = 0;
      let durableNotifies = 0;
      transientClient.subscribe("explorer", () => {
        transientNotifies += 1;
      });
      durableClient.subscribe("explorer", () => {
        durableNotifies += 1;
      });
      await waitUntil(
        () =>
          transientClient.getSnapshot("explorer").status === "ready" &&
          durableClient.getSnapshot("explorer").status === "ready",
      );

      // Closing transientClient must NOT close coord, and must stop notifying transientClient.
      await transientClient.close();
      expect(coord.getState().status).toBe("leader");
      const transientBefore = transientNotifies;

      await durableClient.dispatch({
        method: "upsertContainer",
        params: {
          displayName: "After Transient Close",
          id: "ctr-after-close",
          organizationId: "org-shared",
        },
      });
      await waitUntil(() => {
        const snap = durableClient.getSnapshot("explorer");
        return snap.status === "ready" && snap.state.containers.length === 1;
      });
      expect(durableNotifies).toBeGreaterThanOrEqual(2);
      expect(transientNotifies).toBe(transientBefore);
    } finally {
      await durableClient.close();
      await coord.close();
    }
  });
});
