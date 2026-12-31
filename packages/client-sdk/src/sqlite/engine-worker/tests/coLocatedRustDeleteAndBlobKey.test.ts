import { describe, expect, test } from "bun:test";
import { rpcOk } from "../../../engine/engineProtoWire.testUtils";
import {
  createBrowserRustEngineCoordinator,
  deleteBrowserRustEngineDatabase,
} from "../browserRustEngineCoordinator";
import {
  defaultRustChannelName,
  defaultRustLockName,
} from "../coLocatedRustCrossTab";
import {
  type CoLocatedRustDedicatedWorker,
  createCoLocatedRustEngineCoordinator,
} from "../coLocatedRustEngineCoordinator";
import { resolveWorkerBlobEncryptionKey } from "../coLocatedRustEngineDispatch";
import type {
  CoLocatedRustWorkerMessage,
  CoLocatedRustWorkerRequest,
} from "../coLocatedRustWorkerProtocol";
import type { CoLocatedEngineOpenOptions } from "../protocol";
import {
  LocalBroadcastHub,
  TestLockManager,
  waitUntil,
} from "./coLocatedEngine.testUtils";
import { postedCopy } from "./coLocatedRustEngine.testUtils";

class StubRustWorker implements CoLocatedRustDedicatedWorker {
  readonly requests: CoLocatedRustWorkerRequest[] = [];
  terminated = false;
  failDeleteMessage: string | null = null;
  private reported = false;
  private readonly listeners = new Set<
    (event: MessageEvent<unknown>) => void
  >();

  postMessage(
    posted: CoLocatedRustWorkerRequest,
    transfer?: Transferable[],
  ): void {
    const message = postedCopy(posted, transfer);
    this.requests.push(message);
    queueMicrotask(() => {
      if (this.terminated) return;
      if (message.method === "open") {
        this.emit({
          id: message.id,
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
        });
        return;
      }
      if (message.method === "delete") {
        if (this.failDeleteMessage) {
          this.emit({
            error: this.failDeleteMessage,
            id: message.id,
            ok: false,
          });
          return;
        }
        this.emit({ id: message.id, ok: true, payload: { kind: "deleted" } });
        return;
      }
      if (message.method === "close") {
        this.emit({ id: message.id, ok: true, payload: { kind: "closed" } });
        return;
      }
      // Any frame gets an empty message back, which every response decodes.
      this.emit({
        id: message.id,
        ok: true,
        payload: { bytes: rpcOk([]), kind: "rawProto" },
      });
    });
  }

  addEventListener(
    type: "message" | "error",
    listener:
      | ((event: MessageEvent<unknown>) => void)
      | ((event: Event) => void),
  ): void {
    if (type === "message") {
      this.listeners.add(listener as (event: MessageEvent<unknown>) => void);
      if (this.reported) return;
      this.reported = true;
      queueMicrotask(() => this.emit({ event: "workerStarted" }));
    }
  }

  removeEventListener(
    type: "message" | "error",
    listener:
      | ((event: MessageEvent<unknown>) => void)
      | ((event: Event) => void),
  ): void {
    if (type === "message") {
      this.listeners.delete(listener as (event: MessageEvent<unknown>) => void);
    }
  }

  terminate(): void {
    this.terminated = true;
    this.listeners.clear();
  }

  private emit(message: CoLocatedRustWorkerMessage): void {
    const event = new MessageEvent("message", { data: message });
    for (const listener of Array.from(this.listeners)) {
      listener(event);
    }
  }
}

describe("co-located Rust engine blobKey, follower delete, terminateNow, and unopened delete", () => {
  test("openOptions.blobKey is defensively copied before caller zeroization and used by resolveWorkerBlobEncryptionKey", async () => {
    const callerBlobKey = new Uint8Array(32).fill(0xab);
    const worker = new StubRustWorker();
    const hub = new LocalBroadcastHub();
    const locks = new TestLockManager();

    const coordinator = createCoLocatedRustEngineCoordinator({
      createBroadcastChannel: (name) => hub.create(name),
      createWorker: () => worker,
      locks,
      openOptions: {
        blobKey: callerBlobKey,
        cipher: "chacha20",
        dbName: "blobkey-db",
        key: "k-blob",
        persistence: "memory",
        scopeKey: "scope-blob",
      },
      tabId: "tab-blob",
    });

    // Zeroize caller's buffer synchronously before coordinator.start() opens the worker.
    callerBlobKey.fill(0);

    coordinator.start();
    await waitUntil(() => coordinator.getState().status === "leader");
    const openReq = worker.requests.find((req) => req.method === "open");
    expect(openReq?.method).toBe("open");
    if (openReq?.method === "open") {
      expect(openReq.options.blobKey).toEqual(new Uint8Array(32).fill(0xab));
      const resolved = await resolveWorkerBlobEncryptionKey(
        openReq.options,
        undefined,
      );
      expect(resolved).toEqual(new Uint8Array(32).fill(0xab));
      // Defensive copy: mutating resolved must not mutate openOptions.blobKey.
      resolved.fill(0);
      expect(openReq.options.blobKey).toEqual(new Uint8Array(32).fill(0xab));

      // Omitting openOptions.blobKey falls back deterministically to HKDF(key, scopeKey).
      const { blobKey: _omitted, ...withoutBlobKey } = openReq.options;
      const fallbackA = await resolveWorkerBlobEncryptionKey(
        withoutBlobKey,
        undefined,
      );
      const fallbackB = await resolveWorkerBlobEncryptionKey(
        withoutBlobKey,
        undefined,
      );
      expect(fallbackA).toEqual(fallbackB);
      expect(fallbackA).not.toEqual(new Uint8Array(32).fill(0xab));
    }

    coordinator.terminateNow?.();
    expect(worker.terminated).toBe(true);
    expect(coordinator.getState().status).toBe("closed");
  });

  test("follower deleteDatabase forwards to leader, closes both tabs, and leader rejects forged scope/epoch deletes", async () => {
    const hub = new LocalBroadcastHub();
    const locks = new TestLockManager();
    const leaderWorker = new StubRustWorker();
    const openOptions: CoLocatedEngineOpenOptions = {
      cipher: "chacha20",
      dbName: "shared-delete-db",
      key: "k-shared",
      persistence: "memory",
      scopeKey: "scope-shared",
    };

    const leader = createCoLocatedRustEngineCoordinator({
      createBroadcastChannel: (name) => hub.create(name),
      createWorker: () => leaderWorker,
      locks,
      openOptions,
      tabId: "tab-leader",
    });
    leader.start();
    await waitUntil(() => leader.getState().status === "leader");

    const follower = createCoLocatedRustEngineCoordinator({
      createBroadcastChannel: (name) => hub.create(name),
      createWorker: () => new StubRustWorker(),
      locks,
      openOptions,
      tabId: "tab-follower",
    });
    follower.start();
    await waitUntil(() => follower.getState().status === "follower");

    // Security check: forged cross-tab delete with wrong scopeKey or stale epoch
    // is rejected without deleting or closing the leader.
    const probeChannel = hub.create(defaultRustChannelName(openOptions));
    const replies: unknown[] = [];
    probeChannel.addEventListener("message", (event) => {
      replies.push(event.data);
    });
    const leaderState = leader.getState();
    expect(leaderState.status).toBe("leader");
    if (leaderState.status !== "leader") return;

    probeChannel.postMessage({
      epoch: leaderState.epoch,
      requestId: "forged-scope",
      scopeKey: "scope-attacker",
      senderId: "tab-attacker",
      type: "delete-database",
    });
    probeChannel.postMessage({
      epoch: leaderState.epoch + 99,
      requestId: "forged-epoch",
      scopeKey: openOptions.scopeKey,
      senderId: "tab-attacker",
      type: "delete-database",
    });
    await waitUntil(() => replies.length >= 2);
    expect(replies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ok: false, requestId: "forged-scope" }),
        expect.objectContaining({ ok: false, requestId: "forged-epoch" }),
      ]),
    );
    expect(leader.getState().status).toBe("leader");
    expect(leaderWorker.requests.some((req) => req.method === "delete")).toBe(
      false,
    );
    probeChannel.close();

    // Legitimate follower deleteDatabase() forwards to leader and closes both tabs.
    await follower.deleteDatabase();
    expect(leaderWorker.requests.some((req) => req.method === "delete")).toBe(
      true,
    );
    expect(follower.getState().status).toBe("closed");
    await waitUntil(() => leader.getState().status === "closed");
  });

  test("deleteBrowserRustEngineDatabase sends explicit delete options and terminates worker even on error", async () => {
    const okWorkers: StubRustWorker[] = [];
    class TrackedOkWorker extends StubRustWorker {
      constructor() {
        super();
        okWorkers.push(this);
      }
    }
    const okLocks = new TestLockManager();
    const deleteOpfs = (
      dbName: string,
      opts?: {
        readonly locks?: TestLockManager;
        readonly workerConstructor?: typeof StubRustWorker;
      },
    ) =>
      deleteBrowserRustEngineDatabase({
        dbName,
        persistence: "opfs-sahpool",
        scopeKey: `ns:${dbName}`,
        workerConstructor: opts?.workerConstructor ?? TrackedOkWorker,
        ...(opts?.locks ? { locks: opts.locks } : {}),
      });

    await deleteOpfs("/app-identity-fp-other.db", { locks: okLocks });
    expect(okWorkers).toHaveLength(1);
    expect(okWorkers[0]?.terminated).toBe(true);
    expect(okWorkers[0]?.requests).toHaveLength(1);
    expect(okWorkers[0]?.requests[0]).toMatchObject({
      method: "delete",
      options: {
        cipher: "chacha20",
        dbName: "/app-identity-fp-other.db",
        persistence: "opfs-sahpool",
        scopeKey: "ns:/app-identity-fp-other.db",
      },
    });

    const failingWorkers: StubRustWorker[] = [];
    class TrackedFailingWorker extends StubRustWorker {
      constructor() {
        super();
        this.failDeleteMessage = "OPFS locked";
        failingWorkers.push(this);
      }
    }
    await expect(
      deleteOpfs("/app-identity-fp-locked.db", {
        locks: okLocks,
        workerConstructor: TrackedFailingWorker,
      }),
    ).rejects.toThrow("OPFS locked");
    expect(failingWorkers).toHaveLength(1);
    expect(failingWorkers[0]?.terminated).toBe(true);

    // Without Web Locks available, unopened OPFS delete fails closed instead of racing another tab.
    await expect(deleteOpfs("/app-identity-fp-nolocks.db")).rejects.toThrow(
      "Web Locks API",
    );

    // Unopened delete fails fast with a clear message when another tab holds the leader lock.
    const busyLocks = new TestLockManager();
    busyLocks.held.add(
      defaultRustLockName({ dbName: "/app-identity-fp-busy.db" }),
    );
    await expect(
      deleteOpfs("/app-identity-fp-busy.db", { locks: busyLocks }),
    ).rejects.toThrow("currently open");
  });

  test("createBrowserRustEngineCoordinator reports a busy engine while electing/waiting behind another tab", async () => {
    const hub = new LocalBroadcastHub();
    const locks = new TestLockManager();
    const openOptions: CoLocatedEngineOpenOptions = {
      cipher: "chacha20",
      dbName: "waiting-tab-db",
      key: "k-wait",
      persistence: "memory",
      scopeKey: "scope-wait",
    };

    // Hold the lock externally without announcing a leader so the browser
    // coordinator waits in `electing` longer than the 250ms debounce.
    let releaseExternalLock!: () => void;
    const externalHeld = new Promise<void>((resolve) => {
      releaseExternalLock = resolve;
    });
    const lockTask = locks.request(
      defaultRustLockName(openOptions),
      () => externalHeld,
    );

    const waits: (string | null)[] = [];
    const coordinator = createBrowserRustEngineCoordinator({
      createBroadcastChannel: (name) => hub.create(name),
      locks,
      onEngineWait: (reason) => waits.push(reason),
      openOptions,
      workerConstructor: StubRustWorker,
    });
    coordinator.start();

    await waitUntil(() => waits.includes("busy"), 2_000);
    releaseExternalLock();
    await lockTask;
    await waitUntil(() => coordinator.getState().status === "leader");
    expect(waits.at(-1)).toBeNull();
    await coordinator.close();
  });
});
