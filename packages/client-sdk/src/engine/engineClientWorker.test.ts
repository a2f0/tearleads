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
  private readonly listeners = new Set<
    (event: MessageEvent<unknown>) => void
  >();

  constructor(
    private readonly name: string,
    private readonly hub: TestBroadcastHub,
  ) {}

  addEventListener(
    _type: "message",
    listener: (e: MessageEvent<unknown>) => void,
  ): void {
    this.listeners.add(listener);
  }

  removeEventListener(
    _type: "message",
    listener: (e: MessageEvent<unknown>) => void,
  ): void {
    this.listeners.delete(listener);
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

class InProcessWorker implements CoLocatedRustDedicatedWorker {
  private terminated = false;
  private readonly detach: () => void;
  private readonly toWorker = new Set<(e: MessageEvent<unknown>) => void>();
  private readonly fromWorker = new Set<(e: MessageEvent<unknown>) => void>();

  constructor(wasmModule: WebAssembly.Module) {
    const host = createCoLocatedRustEngineWorkerHost({
      backend: realSqliteWasmBackend,
      blobs: createInMemoryEngineBlobStore(),
      runtimePeerSeed: "engine-client-worker-test-seed",
      wasmModule,
    });
    this.detach = host.attach({
      addEventListener: (_t, fn) => {
        this.toWorker.add(fn);
      },
      postMessage: (msg: CoLocatedRustEngineWorkerMessage) => {
        if (this.terminated) return;
        queueMicrotask(() => {
          if (this.terminated) return;
          const ev = new MessageEvent("message", { data: msg });
          for (const fn of this.fromWorker) fn(ev);
        });
      },
      removeEventListener: (_t, fn) => {
        this.toWorker.delete(fn);
      },
    });
  }

  postMessage(message: CoLocatedRustEngineRequest): void {
    if (this.terminated) return;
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

    const coordA = createCoLocatedRustEngineCoordinator({
      createBroadcastChannel: (name) => hub.create(name),
      createWorker: () => new InProcessWorker(wasmModule),
      locks,
      openOptions,
      tabId: "tab-leader",
    });
    const coordB = createCoLocatedRustEngineCoordinator({
      createBroadcastChannel: (name) => hub.create(name),
      createWorker: () => new InProcessWorker(wasmModule),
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
});
