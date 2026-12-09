import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createBlobByteSource } from "../../data/blobs/blobContracts";
import { createCoLocatedRustBlobStore } from "../../data/blobs/coLocatedRustBlobStore";
import {
  createBrowserRustEngineCoordinator,
  DEFAULT_RUST_ENGINE_WORKER_URL,
} from "./browserRustEngineCoordinator";
import {
  realSqliteWasmBackend,
  TestLockManager,
  waitUntil,
} from "./coLocatedEngine.testUtils";
import {
  type CoLocatedRustBroadcastChannel,
  CoLocatedRustCommandQueue,
  type CoLocatedRustCrossTabMessage,
  defaultRustChannelName,
  defaultRustLockName,
} from "./coLocatedRustCrossTab";
import {
  type CoLocatedRustDedicatedWorker,
  type CoLocatedRustLeaderChangeEvent,
  createCoLocatedRustEngineCoordinator,
} from "./coLocatedRustEngineCoordinator";
import type {
  CoLocatedRustEngineRequest,
  CoLocatedRustEngineWorkerMessage,
} from "./coLocatedRustEngineProtocol";
import {
  createCoLocatedRustEngineWorkerHost,
  createInMemoryEngineBlobStore,
} from "./coLocatedRustEngineWorker";
import { CoLocatedRustWorkerClient } from "./coLocatedRustWorkerClient";
import type {
  CoLocatedDatabaseBackend,
  CoLocatedEngineOpenOptions,
} from "./protocol";

const ENGINE_WASM_PATH = resolve(
  import.meta.dir,
  "../../../../core/pkg/engine/tearleads_engine_wasm.wasm",
);

class LocalBroadcastHub {
  private readonly channels = new Map<string, Set<LocalChannelEndpoint>>();

  create(name: string): LocalChannelEndpoint {
    const endpoint = new LocalChannelEndpoint(name, this);
    const group = this.channels.get(name) ?? new Set();
    group.add(endpoint);
    this.channels.set(name, group);
    return endpoint;
  }

  broadcast(
    name: string,
    sender: LocalChannelEndpoint,
    message: CoLocatedRustCrossTabMessage,
  ): void {
    for (const target of this.channels.get(name) ?? []) {
      if (target !== sender) {
        target.deliver(message);
      }
    }
  }

  remove(name: string, endpoint: LocalChannelEndpoint): void {
    this.channels.get(name)?.delete(endpoint);
  }
}

class LocalChannelEndpoint implements CoLocatedRustBroadcastChannel {
  private readonly target = new EventTarget();
  private readonly listeners = new Map<
    (event: MessageEvent<unknown>) => void,
    EventListener
  >();
  private closed = false;

  constructor(
    private readonly name: string,
    private readonly hub: LocalBroadcastHub,
  ) {}

  postMessage(message: CoLocatedRustCrossTabMessage): void {
    if (!this.closed) {
      this.hub.broadcast(this.name, this, message);
    }
  }

  deliver(message: CoLocatedRustCrossTabMessage): void {
    if (!this.closed) {
      queueMicrotask(() => {
        if (!this.closed) {
          this.target.dispatchEvent(
            new MessageEvent("message", { data: message }),
          );
        }
      });
    }
  }

  addEventListener(
    type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ): void {
    const wrapped: EventListener = (event) => {
      if (event instanceof MessageEvent) {
        listener(event);
      }
    };
    this.listeners.set(listener, wrapped);
    this.target.addEventListener(type, wrapped);
  }

  removeEventListener(
    type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ): void {
    const wrapped = this.listeners.get(listener);
    if (wrapped) {
      this.listeners.delete(listener);
      this.target.removeEventListener(type, wrapped);
    }
  }

  close(): void {
    this.closed = true;
    this.hub.remove(this.name, this);
  }
}

class InProcessRustWorker implements CoLocatedRustDedicatedWorker {
  private readonly hostSide = new EventTarget();
  private readonly workerSide = new EventTarget();
  private readonly msgListeners = new Map<
    (event: MessageEvent<unknown>) => void,
    EventListener
  >();
  private readonly errListeners = new Map<
    (event: Event) => void,
    EventListener
  >();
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
          if (event instanceof MessageEvent) {
            listener(event);
          }
        });
      },
      postMessage: (message: CoLocatedRustEngineWorkerMessage) => {
        if (!this.terminated) {
          queueMicrotask(() => {
            if (!this.terminated) {
              this.hostSide.dispatchEvent(
                new MessageEvent("message", { data: message }),
              );
            }
          });
        }
      },
    });
  }

  postMessage(request: CoLocatedRustEngineRequest): void {
    if (!this.terminated) {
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
      const msgFn = listener as (event: MessageEvent<unknown>) => void;
      const wrapped: EventListener = (event) => {
        if (event instanceof MessageEvent) {
          msgFn(event);
        }
      };
      this.msgListeners.set(msgFn, wrapped);
      this.hostSide.addEventListener("message", wrapped);
    } else {
      const errFn = listener as (event: Event) => void;
      const wrapped: EventListener = (event) => errFn(event);
      this.errListeners.set(errFn, wrapped);
      this.hostSide.addEventListener("error", wrapped);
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
      const msgFn = listener as (event: MessageEvent<unknown>) => void;
      const wrapped = this.msgListeners.get(msgFn);
      if (wrapped) {
        this.msgListeners.delete(msgFn);
        this.hostSide.removeEventListener("message", wrapped);
      }
    } else {
      const errFn = listener as (event: Event) => void;
      const wrapped = this.errListeners.get(errFn);
      if (wrapped) {
        this.errListeners.delete(errFn);
        this.hostSide.removeEventListener("error", wrapped);
      }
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
        target.addEventListener(type, listener as EventListener);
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
    expect(client.getStatus()).toBe("opening");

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
    queue.failAll("leader closed");
    await expect(failed).rejects.toThrow("leader closed");
  });

  test("auto-recovers via backoff retry, isolates locks by scopeKey, signals failover via onLeaderChange, and drives BlobStore + syncSetSession", async () => {
    const wasmBytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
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
    expect(defaultRustLockName(optsA)).not.toBe(defaultRustLockName(optsB));
    expect(defaultRustChannelName(optsA)).not.toBe(
      defaultRustChannelName(optsB),
    );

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

    // BlobStore adapter over the Rust engine coordinator (put, read, byteSource range, delete, assertCurrent).
    const storeA = createCoLocatedRustBlobStore(tabA, { namespace: "ns-a" });
    const storeB = createCoLocatedRustBlobStore(tabA, { namespace: "ns-b" });
    const payload = new TextEncoder().encode("synchronous-opfs-blob-bytes");
    await storeA.writeBytes("item-1", payload);
    await storeB.writeBytes("item-1", new TextEncoder().encode("other-ns"));
    expect(await storeA.readBytes("item-1")).toEqual(payload);
    expect(
      new TextDecoder().decode(
        (await storeB.readBytes("item-1")) ?? new Uint8Array(),
      ),
    ).toBe("other-ns");
    const source = await storeA.openByteSource("item-1");
    expect(source).not.toBeNull();
    expect(source?.byteLength).toBe(payload.byteLength);
    if (source) {
      expect(new TextDecoder().decode(await source.read(0, 11))).toBe(
        "synchronous",
      );
    }
    await storeA.writeByteSource(
      "item-2",
      createBlobByteSource(new TextEncoder().encode("streamed-source")),
    );
    expect(
      new TextDecoder().decode(
        (await storeA.readBytes("item-2")) ?? new Uint8Array(),
      ),
    ).toBe("streamed-source");
    await expect(
      storeA.writeBytes("item-1", payload, () => {
        throw new Error("stale-caller");
      }),
    ).rejects.toThrow("stale-caller");
    await storeA.deleteBytes("item-1");
    expect(await storeA.readBytes("item-1")).toBeNull();

    // syncSetSession command reaches the worker cleanly (rejected until syncStart initializes config).
    await expect(
      tabA.execute({
        method: "syncSetSession",
        session: { issuedAtMs: Date.now(), token: "tok-1", userId: "u-1" },
      }),
    ).rejects.toThrow(/syncInit|initialized/i);

    // Tab B joins as follower, then promotes with isFailover === true when Tab A closes!
    const tabBLeaderEvents: CoLocatedRustLeaderChangeEvent[] = [];
    const tabB = createCoLocatedRustEngineCoordinator({
      createBroadcastChannel: (name) => hub.create(name),
      createWorker: () => new InProcessRustWorker(wasmBytes),
      locks,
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
});
