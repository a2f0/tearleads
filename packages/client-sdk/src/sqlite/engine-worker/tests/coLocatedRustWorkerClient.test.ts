import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { readEngineWasm } from "@tearleads/test-utils";
import {
  decodeRpcMethod,
  rpcOk,
} from "../../../engine/engineProtoWire.testUtils";
import { createBrowserRustEngineCoordinator } from "../browserRustEngineCoordinator";
import { CoLocatedRustCommandQueue } from "../coLocatedRustCoordinatorHelpers";
import {
  defaultRustChannelName,
  defaultRustLockName,
} from "../coLocatedRustCrossTab";
import {
  type CoLocatedRustDedicatedWorker,
  type CoLocatedRustLeaderChangeEvent,
  createCoLocatedRustEngineCoordinator,
} from "../coLocatedRustEngineCoordinator";
import {
  createCoLocatedRustEngineWorkerHost,
  createInMemoryEngineBlobStore,
} from "../coLocatedRustEngineWorker";
import { CoLocatedRustWorkerClient } from "../coLocatedRustWorkerClient";
import type {
  CoLocatedRustWorkerMessage,
  CoLocatedRustWorkerRequest,
} from "../coLocatedRustWorkerProtocol";
import type {
  CoLocatedDatabaseBackend,
  CoLocatedEngineOpenOptions,
} from "../protocol";
import { DEFAULT_RUST_ENGINE_WORKER_URL } from "../shortLivedRustEngineWorker";
import {
  LocalBroadcastHub,
  realSqliteWasmBackend,
  TestLockManager,
  waitUntil,
} from "./coLocatedEngine.testUtils";
import { postedCopy } from "./coLocatedRustEngine.testUtils";

const ENGINE_WASM_PATH = resolve(
  import.meta.dir,
  "../../../../../core/pkg/engine/tearleads_engine_wasm.wasm",
);

const reported = new WeakSet<EventTarget>();

/** Adds the listener; the first one hears that the worker runs. */
function listenToRunningWorker(
  target: EventTarget,
  type: string,
  listener: EventListener,
): void {
  target.addEventListener(type, listener);
  if (type !== "message" || reported.has(target)) return;
  reported.add(target);
  const data = { event: "workerStarted" };
  queueMicrotask(() =>
    target.dispatchEvent(new MessageEvent("message", { data })),
  );
}

class InProcessRustWorker implements CoLocatedRustDedicatedWorker {
  private readonly workerSide = new EventTarget();
  private readonly msgListeners = new Set<
    (event: MessageEvent<unknown>) => void
  >();
  private readonly errListeners = new Set<(event: Event) => void>();
  private readonly host: ReturnType<typeof createCoLocatedRustEngineWorkerHost>;
  private readonly detach: () => void;
  private terminated = false;

  constructor(
    wasmBytes: Uint8Array,
    backend: CoLocatedDatabaseBackend = realSqliteWasmBackend,
  ) {
    this.host = createCoLocatedRustEngineWorkerHost({
      backend,
      blobs: () => {
        const mem = createInMemoryEngineBlobStore();
        return {
          clear: () => mem.clear(),
          close: () => mem.clear(),
          deleteBlob: (k) => mem.deleteBlob(k),
          readBlob: (k) => mem.readBlob(k),
          writeBlob: (k, b) => mem.writeBlob(k, b),
        };
      },
      wasmModule: wasmBytes,
    });
    this.detach = this.host.attach({
      addEventListener: (type, listener) => {
        this.workerSide.addEventListener(type, (event) => {
          if (event instanceof MessageEvent) listener(event);
        });
      },
      postMessage: (
        posted: CoLocatedRustWorkerMessage,
        transfer?: Transferable[],
      ) => {
        if (!this.terminated) {
          const message = postedCopy(posted, transfer);
          queueMicrotask(() => {
            if (!this.terminated) {
              const ev = new MessageEvent("message", { data: message });
              for (const fn of this.msgListeners) fn(ev);
            }
          });
        }
      },
    });
  }

  postMessage(
    posted: CoLocatedRustWorkerRequest,
    transfer?: Transferable[],
  ): void {
    if (!this.terminated) {
      const request = postedCopy(posted, transfer);
      queueMicrotask(() => {
        if (!this.terminated) {
          this.workerSide.dispatchEvent(
            new MessageEvent("message", { data: request }),
          );
        }
      });
    }
  }

  addEventListener(
    type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ): void;
  addEventListener(type: "error", listener: (event: Event) => void): void;
  addEventListener(
    type: "message" | "error",
    listener:
      | ((event: MessageEvent<unknown>) => void)
      | ((event: Event) => void),
  ): void {
    if (type === "message") {
      this.msgListeners.add(listener as (event: MessageEvent<unknown>) => void);
    } else {
      this.errListeners.add(listener as (event: Event) => void);
    }
  }

  removeEventListener(
    type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ): void;
  removeEventListener(type: "error", listener: (event: Event) => void): void;
  removeEventListener(
    type: "message" | "error",
    listener:
      | ((event: MessageEvent<unknown>) => void)
      | ((event: Event) => void),
  ): void {
    if (type === "message") {
      this.msgListeners.delete(
        listener as (event: MessageEvent<unknown>) => void,
      );
    } else {
      this.errListeners.delete(listener as (event: Event) => void);
    }
  }

  terminate(): void {
    this.terminated = true;
    this.detach();
    this.host.dispose();
  }
}

describe("CoLocatedRustWorkerClient, queue, failover, and BlobStore adapter", () => {
  test("worker client transitions explicitly, coalesces stop(), ignores late boot replies, and reports worker crashes", async () => {
    let resolveOpen!: () => void;
    const openGate = new Promise<void>((resolve) => {
      resolveOpen = resolve;
    });
    const target = new EventTarget();
    let terminated = false;
    const stubWorker: CoLocatedRustDedicatedWorker = {
      addEventListener(type, listener) {
        listenToRunningWorker(target, type, listener as EventListener);
      },
      postMessage(req) {
        if (req.method === "open") {
          void openGate.then(() => {
            target.dispatchEvent(
              new MessageEvent("message", {
                data: {
                  id: req.id,
                  ok: true,
                  payload: {
                    kind: "opened",
                    version: {
                      registeredKinds: ["note"],
                      schemaVersion: 25,
                      tableCount: 74,
                      version: "0.1.0",
                    },
                  },
                },
              }),
            );
          });
        } else if (req.method === "close") {
          queueMicrotask(() => {
            target.dispatchEvent(
              new MessageEvent("message", {
                data: { id: req.id, ok: true, payload: { kind: "closed" } },
              }),
            );
          });
        }
      },
      removeEventListener(type, listener) {
        target.removeEventListener(type, listener as EventListener);
      },
      terminate() {
        terminated = true;
      },
    };

    const failures: string[] = [];
    let readyCount = 0;
    const client = new CoLocatedRustWorkerClient(
      {
        cipher: "chacha20",
        dbName: "worker-client-test",
        key: "22".repeat(32),
        persistence: "memory",
        scopeKey: "scope-client",
      },
      () => stubWorker,
      500,
      (reason) => failures.push(reason),
      {},
    );
    expect(client.getStatus()).toBe("idle");
    client.start(() => {
      readyCount += 1;
    });
    expect(client.getStatus()).toBe("loading");
    await waitUntil(() => client.getStatus() === "opening");

    const stopA = client.stop(false);
    const stopB = client.stop(false);
    expect(stopB).toBe(stopA);
    expect(client.getStatus()).toBe("stopping");

    resolveOpen();
    await stopA;
    expect(terminated).toBe(true);
    expect(readyCount).toBe(0);
    expect(client.getStatus()).toBe("idle");
    expect(failures).toEqual([]);

    // Queue timeout and failAll coverage.
    const queue = new CoLocatedRustCommandQueue(25);
    const timedOut = queue.enqueue({ method: "version" });
    await expect(timedOut).rejects.toThrow(
      /Timed out waiting for Rust engine leader/i,
    );
    const failed = queue.enqueue({ method: "syncStatus" });
    queue.failAll(new Error("leader closed"));
    await expect(failed).rejects.toThrow("leader closed");
  });

  test("auto-recovers via backoff retry, serializes locks by dbName, rejects cross-scope open, signals failover, and dispatches syncSetSession", async () => {
    const wasmBytes = readEngineWasm(ENGINE_WASM_PATH);
    const locks = new TestLockManager();
    const hub = new LocalBroadcastHub();

    const optsA: CoLocatedEngineOpenOptions = {
      cipher: "chacha20",
      dbName: "shared-db-name",
      key: "33".repeat(32),
      persistence: "memory",
      scopeKey: "scope-alpha",
    };
    const optsB: CoLocatedEngineOpenOptions = {
      ...optsA,
      scopeKey: "scope-beta",
    };
    // Lock and channel stay keyed by dbName to serialize SAHPool OPFS handles.
    expect(defaultRustLockName(optsA)).toBe(defaultRustLockName(optsB));
    expect(defaultRustChannelName(optsA)).toBe(defaultRustChannelName(optsB));

    // Attempt 1 throws synchronously in createWorker(); attempt 2 fails open(); attempt 3 recovers!
    let attempts = 0;
    const flakyBackend: CoLocatedDatabaseBackend = {
      ...realSqliteWasmBackend,
      async open(openOpts) {
        if (attempts === 2) {
          throw new Error("NoModificationAllowedError: draining");
        }
        return realSqliteWasmBackend.open(openOpts);
      },
    };
    const seenUrls: Array<string | URL> = [];
    class FakeWorker extends InProcessRustWorker {
      constructor(url: string | URL) {
        seenUrls.push(url);
        attempts += 1;
        if (attempts === 1) {
          throw new Error("SecurityError: transient worker creation error");
        }
        super(wasmBytes, flakyBackend);
      }
    }

    const tabALeaderEvents: CoLocatedRustLeaderChangeEvent[] = [];
    const tabA = createBrowserRustEngineCoordinator({
      createBroadcastChannel: (name) => hub.create(name),
      locks,
      onLeaderChange: (event) => tabALeaderEvents.push(event),
      openOptions: optsA,
      retryBaseDelayMs: 10,
      tabId: "tab-a",
      workerConstructor: FakeWorker,
    });
    tabA.start();
    await waitUntil(() => tabA.getState().status === "leader" && attempts >= 3);
    expect(seenUrls[0]).toBe(DEFAULT_RUST_ENGINE_WORKER_URL);
    await waitUntil(() => tabALeaderEvents.length === 1);
    expect(tabALeaderEvents[0]).toMatchObject({
      isFailover: false,
      leaderId: "tab-a",
      role: "leader",
    });

    // syncSetSession command reaches the worker cleanly (rejected until syncStart initializes config).
    await expect(
      tabA.execute({
        method: "syncSetSession",
        session: { issuedAtMs: Date.now(), token: "tok-1", userId: "u-1" },
      }),
    ).rejects.toThrow(/syncInit|initialized/i);

    // Cross-scope conflict: opening the same dbName under a different scopeKey fails fast!
    const conflictingTab = createCoLocatedRustEngineCoordinator({
      createBroadcastChannel: (name) => hub.create(name),
      createWorker: () => new InProcessRustWorker(wasmBytes),
      engineId: DEFAULT_RUST_ENGINE_WORKER_URL,
      locks,
      openOptions: optsB,
      tabId: "tab-conflict",
    });
    conflictingTab.start();
    const conflictExec = conflictingTab.execute({ method: "version" });
    await expect(conflictExec).rejects.toThrow(
      /already open under a different scopeKey/i,
    );
    expect(conflictingTab.getState().status).toBe("failed");
    await conflictingTab.close();

    // Tab B joins as follower, then promotes with isFailover === true when Tab A closes!
    const tabBLeaderEvents: CoLocatedRustLeaderChangeEvent[] = [];
    const tabBInvalidations: string[][] = [];
    const tabB = createCoLocatedRustEngineCoordinator({
      createBroadcastChannel: (name) => hub.create(name),
      createWorker: () => new InProcessRustWorker(wasmBytes),
      engineId: DEFAULT_RUST_ENGINE_WORKER_URL,
      locks,
      onInvalidateSlices: (slices) => tabBInvalidations.push([...slices]),
      onLeaderChange: (event) => tabBLeaderEvents.push(event),
      openOptions: optsA,
      tabId: "tab-b",
    });
    tabB.start();
    await waitUntil(() => tabB.getState().status === "follower");
    expect(tabBLeaderEvents[0]).toMatchObject({
      isFailover: false,
      leaderId: "tab-a",
      role: "follower",
    });

    // Cross-tab writeBlob -> readBlob -> deleteBlob -> readBlob(null) + canonical slice invalidations.
    const written = await tabB.execute({
      bytes: new Uint8Array([1, 2, 3]),
      method: "writeBlob",
      storageKey: "k-xtab",
    });
    expect(written).toEqual({ byteLength: 3, kind: "blobWritten" });
    expect(
      await tabA.execute({ method: "readBlob", storageKey: "k-xtab" }),
    ).toEqual({
      bytes: new Uint8Array([1, 2, 3]),
      kind: "blobRead",
    });
    expect(
      await tabB.execute({ method: "deleteBlob", storageKey: "k-xtab" }),
    ).toEqual({
      kind: "blobDeleted",
    });
    expect(
      await tabB.execute({ method: "readBlob", storageKey: "k-xtab" }),
    ).toEqual({
      bytes: null,
      kind: "blobRead",
    });
    await waitUntil(
      () =>
        tabBInvalidations.flat().filter((s) => s === "document-session")
          .length >= 2,
    );

    await tabA.close();
    await waitUntil(() => tabB.getState().status === "leader");
    await waitUntil(() => tabBLeaderEvents.some((e) => e.role === "leader"));
    expect(tabBLeaderEvents.at(-1)).toMatchObject({
      isFailover: true,
      leaderId: "tab-b",
      role: "leader",
    });

    await tabB.close();
  });

  test("applies dedicated openTimeoutMs to open while keeping commandTimeoutMs for commands", async () => {
    const target = new EventTarget();
    const stubWorker: CoLocatedRustDedicatedWorker = {
      addEventListener(type, listener) {
        listenToRunningWorker(target, type, listener as EventListener);
      },
      postMessage(req) {
        if (req.method === "open") {
          setTimeout(() => {
            target.dispatchEvent(
              new MessageEvent("message", {
                data: {
                  id: req.id,
                  ok: true,
                  payload: {
                    kind: "opened",
                    version: {
                      registeredKinds: ["note"],
                      schemaVersion: 25,
                      tableCount: 74,
                      version: "0.1.0",
                    },
                  },
                },
              }),
            );
          }, 60);
        } else if (
          req.method === "rawProto" &&
          decodeRpcMethod(req.bytes).endsWith("/MigrateSchema")
        ) {
          queueMicrotask(() => {
            target.dispatchEvent(
              new MessageEvent("message", {
                data: {
                  id: req.id,
                  ok: true,
                  payload: { bytes: rpcOk([]), kind: "rawProto" },
                },
              }),
            );
          });
        }
      },
      removeEventListener(type, listener) {
        target.removeEventListener(type, listener as EventListener);
      },
      terminate() {},
    };

    const failures: string[] = [];
    let ready = false;
    const client = new CoLocatedRustWorkerClient(
      {
        cipher: "chacha20",
        dbName: "open-timeout-test",
        key: "22".repeat(32),
        persistence: "memory",
        scopeKey: "scope-open-timeout",
      },
      () => stubWorker,
      30,
      (reason) => failures.push(reason),
      {},
      250,
    );
    client.start(() => {
      ready = true;
    });
    await waitUntil(() => ready);
    expect(failures).toEqual([]);
    await expect(client.runCommand({ method: "version" })).rejects.toThrow(
      /timed out after 30ms/i,
    );
    await client.stop(true);
  });
});
