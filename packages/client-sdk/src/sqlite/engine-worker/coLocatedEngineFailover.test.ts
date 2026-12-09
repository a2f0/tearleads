import { describe, expect, test } from "bun:test";
import {
  InProcessCoLocatedWorker,
  realSqliteWasmBackend,
  TestBroadcastHub,
  type TestChannelEndpoint,
  TestLockManager,
  waitUntil,
} from "./coLocatedEngine.testUtils";
import { createCoLocatedEngineCoordinator } from "./coLocatedEngineCoordinator";
import type { CoLocatedSqliteDatabase } from "./coLocatedStorageBridge";
import {
  type CoLocatedDedicatedWorker,
  CoLocatedWorkerClient,
} from "./coLocatedWorkerClient";
import { installTestOpfs } from "./opfsTestShim.testUtils";
import type {
  CoLocatedCheckpointEntry,
  CoLocatedCommandResult,
  CoLocatedEngineOpenOptions,
  CoLocatedWorkerRequest,
} from "./protocol";

const TEST_KEY_HEX = "11".repeat(32);

function makeCheckpoints(
  count: number,
  prefix = "doc",
): CoLocatedCheckpointEntry[] {
  return Array.from({ length: count }, (_, idx) => ({
    key: `${prefix}/${String(idx).padStart(4, "0")}`,
    updatedAtMs: 1_700_000_000_000 + idx,
    valueText: `checkpoint-value-${idx}`,
    version: idx + 1,
  }));
}

describe("co-located engine worker failover and recovery", () => {
  test("persists encrypted OPFS data + durable revision across abrupt leader crash failover and fails in-flight forwarded calls immediately", async () => {
    const uninstallOpfs = installTestOpfs();
    const dbName = `co-located-opfs-${crypto.randomUUID()}.sqlite3`;
    const openOptions: CoLocatedEngineOpenOptions = {
      cipher: "chacha20",
      dbName,
      key: TEST_KEY_HEX,
      persistence: "opfs-sahpool",
      scopeKey: "co-located-multi-tab",
    };

    try {
      const locks = new TestLockManager();
      const hub = new TestBroadcastHub();
      const lockName = `lock:${dbName}`;
      const channelName = `chan:${dbName}`;
      const tab2Snapshots: CoLocatedCommandResult[] = [];
      const tab1Refs: {
        channel: TestChannelEndpoint | null;
        worker: InProcessCoLocatedWorker | null;
        dbHandle: CoLocatedSqliteDatabase | null;
      } = { channel: null, dbHandle: null, worker: null };
      let tab2WorkerCount = 0;

      // Wrap realSqliteWasmBackend so we can simulate an abrupt tab death
      // releasing the OS/browser OPFS handles without calling tab1.close().
      const tab1Backend = {
        ...realSqliteWasmBackend,
        async open(opts: CoLocatedEngineOpenOptions) {
          const db = await realSqliteWasmBackend.open(opts);
          tab1Refs.dbHandle = db;
          return db;
        },
      };

      const tab1 = createCoLocatedEngineCoordinator({
        channelName,
        createBroadcastChannel: (name) => {
          const endpoint = hub.create(name);
          tab1Refs.channel = endpoint;
          return endpoint;
        },
        createWorker: () => {
          const worker = new InProcessCoLocatedWorker(tab1Backend);
          tab1Refs.worker = worker;
          return worker;
        },
        lockName,
        locks,
        openOptions,
        tabId: "tab-1",
      });

      tab1.start();
      await waitUntil(
        () =>
          tab1.getState().status === "leader" &&
          tab1.getLatestSnapshot() !== null,
      );

      const tab2 = createCoLocatedEngineCoordinator({
        channelName,
        commandTimeoutMs: 10_000,
        createBroadcastChannel: (name) => hub.create(name),
        createWorker: () => {
          tab2WorkerCount += 1;
          return new InProcessCoLocatedWorker();
        },
        lockName,
        locks,
        onSnapshot: (snap) => tab2Snapshots.push(snap),
        openOptions,
        tabId: "tab-2",
      });

      tab2.start();
      await waitUntil(() => {
        const s = tab2.getState();
        return s.status === "follower" && s.leaderId === "tab-1";
      });
      expect(tab2WorkerCount).toBe(0);

      // Followers refuse deleteDatabase() explicitly instead of silently no-oping.
      await expect(tab2.deleteDatabase()).rejects.toThrow(
        "deleteDatabase() can only be called on the active leader tab.",
      );

      // Follower forwards a 25-row write; durable revision becomes 1.
      const batchFromFollower = makeCheckpoints(25, "opfs");
      const followerResult = await tab2.upsertCheckpoints(batchFromFollower);
      expect(followerResult.revision).toBe(1);
      expect(followerResult.snapshot.totalCount).toBe(25);
      await waitUntil(() =>
        tab2Snapshots.some((snap) => snap.snapshot.totalCount === 25),
      );

      // Simulate an ABRUPT leader crash (no tab1.close()!):
      // 1) Silence tab1's channel & terminate its worker while releasing its SAHPool handles.
      // 2) Follower dispatches a command to the dead leader.
      // 3) Browser reclaims tab1's Web Lock -> Tab 2 promotes automatically and fails
      //    the dead-leader forwarded promise immediately (not waiting 10s!).
      tab1Refs.channel?.close();
      tab1Refs.worker?.terminate();
      await realSqliteWasmBackend.close(tab1Refs.dbHandle);

      const inFlightDuringCrash = tab2.querySnapshot();
      locks.forceRelease(lockName);

      await expect(inFlightDuringCrash).rejects.toThrow(
        "Promoted to co-located engine leader; previous leader disconnected.",
      );
      await waitUntil(
        () =>
          tab2.getState().status === "leader" &&
          tab2.getLatestSnapshot()?.revision === 1,
      );
      expect(tab2WorkerCount).toBe(1);

      // Promoted leader restored durable revision = 1 and all 25 encrypted OPFS rows.
      const persisted = await tab2.querySnapshot();
      expect(persisted.revision).toBe(1);
      expect(persisted.snapshot.totalCount).toBe(25);
      expect(persisted.snapshot.entries).toEqual(batchFromFollower);

      // Next write on the promoted leader advances durable revision strictly to 2.
      const afterFailoverWrite = await tab2.upsertCheckpoints([
        {
          key: "opfs/after-failover",
          updatedAtMs: 1_700_000_888_000,
          valueText: "promoted-leader-ok",
          version: 1,
        },
      ]);
      expect(afterFailoverWrite.revision).toBe(2);
      expect(afterFailoverWrite.snapshot.totalCount).toBe(26);

      await tab2.deleteDatabase();
    } finally {
      uninstallOpfs();
    }
  });

  test("recovers from WORKER_FAILED boot error via retry() and ignores late boot replies after stop()", async () => {
    let attempt = 0;
    const locks = new TestLockManager();
    const hub = new TestBroadcastHub();
    const failingBackend = {
      ...realSqliteWasmBackend,
      async open(opts: CoLocatedEngineOpenOptions) {
        attempt += 1;
        if (attempt === 1) {
          throw new Error("NoModificationAllowedError: handles draining");
        }
        return realSqliteWasmBackend.open(opts);
      },
    };

    const coordinator = createCoLocatedEngineCoordinator({
      createBroadcastChannel: (name) => hub.create(name),
      createWorker: () => new InProcessCoLocatedWorker(failingBackend),
      locks,
      openOptions: {
        cipher: "chacha20",
        dbName: `/co-located-retry-${crypto.randomUUID()}.db`,
        key: TEST_KEY_HEX,
        persistence: "memory",
        scopeKey: "co-located-retry",
      },
    });

    coordinator.start();
    await waitUntil(() => coordinator.getState().status === "failed");
    expect(locks.held.size).toBe(0);

    coordinator.retry();
    await waitUntil(
      () =>
        coordinator.getState().status === "leader" &&
        coordinator.getLatestSnapshot() !== null,
    );
    const write = await coordinator.upsertCheckpoints(makeCheckpoints(3, "ok"));
    expect(write.revision).toBe(1);
    expect(write.snapshot.totalCount).toBe(3);
    await coordinator.close();

    // Verify CoLocatedWorkerClient ignores a late boot reply after stop() begins.
    let resolveOpen!: () => void;
    const openGate = new Promise<void>((resolve) => {
      resolveOpen = resolve;
    });
    const slowWorker = new EventTarget();
    let terminated = false;
    const workerStub: CoLocatedDedicatedWorker = {
      addEventListener: (type, listener) =>
        slowWorker.addEventListener(type, listener),
      postMessage(request: CoLocatedWorkerRequest) {
        if (request.method === "open") {
          void openGate.then(() => {
            slowWorker.dispatchEvent(
              new MessageEvent("message", {
                data: {
                  id: request.id,
                  ok: true,
                  payload: { kind: "opened", revision: 0 },
                },
              }),
            );
          });
        } else if (request.method === "close") {
          queueMicrotask(() => {
            slowWorker.dispatchEvent(
              new MessageEvent("message", {
                data: {
                  id: request.id,
                  ok: true,
                  payload: { kind: "closed" },
                },
              }),
            );
          });
        }
      },
      terminate() {
        terminated = true;
      },
    };

    let bootedCalls = 0;
    const client = new CoLocatedWorkerClient(
      {
        cipher: "chacha20",
        dbName: "/slow-boot.db",
        key: TEST_KEY_HEX,
        persistence: "memory",
        scopeKey: "slow-boot",
      },
      () => workerStub,
      5_000,
      () => {},
    );
    client.start(() => {
      bootedCalls += 1;
    });
    expect(client.getState().status).toBe("booting");

    const stopPromise = client.stop(false);
    resolveOpen();
    await stopPromise;

    expect(terminated).toBe(true);
    expect(bootedCalls).toBe(0);
    expect(client.getState().status).toBe("idle");
  });
});
