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

      // Follower forwards a 25-row write; durable revision becomes 1 and onSnapshot fires ONCE.
      const batchFromFollower = makeCheckpoints(25, "opfs");
      const followerResult = await tab2.upsertCheckpoints(batchFromFollower);
      expect(followerResult.revision).toBe(1);
      expect(followerResult.snapshot.totalCount).toBe(25);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(tab2Snapshots.filter((snap) => snap.revision === 1)).toHaveLength(
        1,
      );
      // Filtered query forwarded by follower must not clobber cached unfiltered snapshot.
      const followerFiltered = await tab2.querySnapshot("opfs/0000");
      expect(followerFiltered.snapshot.totalCount).toBe(1);
      expect(tab2.getLatestSnapshot()?.snapshot.totalCount).toBe(25);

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

  test("auto-recovers from synchronous createWorker() throw and async WORKER_FAILED via backoff retry", async () => {
    let attempt = 0;
    const locks = new TestLockManager();
    const hub = new TestBroadcastHub();
    const failingBackend = {
      ...realSqliteWasmBackend,
      async open(opts: CoLocatedEngineOpenOptions) {
        if (attempt === 2) {
          throw new Error("NoModificationAllowedError: handles draining");
        }
        return realSqliteWasmBackend.open(opts);
      },
    };

    const coordinator = createCoLocatedEngineCoordinator({
      createBroadcastChannel: (name) => hub.create(name),
      createWorker: () => {
        attempt += 1;
        if (attempt === 1) {
          throw new Error("SecurityError: worker construction failed");
        }
        return new InProcessCoLocatedWorker(failingBackend);
      },
      locks,
      openOptions: {
        cipher: "chacha20",
        dbName: `/co-located-retry-${crypto.randomUUID()}.db`,
        key: TEST_KEY_HEX,
        persistence: "memory",
        scopeKey: "co-located-retry",
      },
      retryBaseDelayMs: 15,
    });

    // Attempt 1 throws synchronously in createWorker(); attempt 2 throws in open();
    // automatic backoff retries reach attempt 3 and promote cleanly without manual retry().
    coordinator.start();
    await waitUntil(
      () =>
        attempt >= 3 &&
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
    // Second concurrent stop() coalesces onto the same graceful close promise.
    const secondStop = client.stop(false);
    expect(secondStop).toBe(stopPromise);
    resolveOpen();
    await stopPromise;

    expect(terminated).toBe(true);
    expect(bootedCalls).toBe(0);
    expect(client.getState().status).toBe("idle");
  });

  test("handles graceful leader close() handover plus forwarded and queued command timeouts", async () => {
    const locks = new TestLockManager();
    const hub = new TestBroadcastHub();
    const lockName = `graceful-lock-${crypto.randomUUID()}`;
    const channelName = `graceful-chan-${crypto.randomUUID()}`;
    const openOptions: CoLocatedEngineOpenOptions = {
      cipher: "chacha20",
      dbName: `/graceful-${crypto.randomUUID()}.db`,
      key: TEST_KEY_HEX,
      persistence: "memory",
      scopeKey: "co-located-graceful",
    };

    const leader = createCoLocatedEngineCoordinator({
      channelName,
      createBroadcastChannel: (name) => hub.create(name),
      createWorker: () => new InProcessCoLocatedWorker(),
      lockName,
      locks,
      openOptions,
      tabId: "graceful-1",
    });
    leader.start();
    await waitUntil(
      () =>
        leader.getState().status === "leader" &&
        leader.getLatestSnapshot() !== null,
    );

    const followerStates: string[] = [];
    const follower = createCoLocatedEngineCoordinator({
      channelName,
      createBroadcastChannel: (name) => hub.create(name),
      createWorker: () => new InProcessCoLocatedWorker(),
      lockName,
      locks,
      onStateChange: (s) => followerStates.push(s.status),
      openOptions,
      tabId: "graceful-2",
    });
    follower.start();
    await waitUntil(() => follower.getState().status === "follower");

    // Graceful close broadcasts leader-closing -> LEADER_LOST -> Web Lock handover -> leader.
    // Concurrent close() calls coalesce and hold the lock until worker shutdown completes.
    const close1 = leader.close();
    const close2 = leader.close();
    expect(close2).toBe(close1);
    await close1;
    await waitUntil(
      () =>
        follower.getState().status === "leader" &&
        follower.getLatestSnapshot() !== null,
    );
    expect(followerStates).toContain("follower");
    expect(followerStates).toContain("leader");
    await follower.close();

    // Queued command while leader lock is permanently held times out cleanly.
    const blockedLocks = new TestLockManager();
    const blockedLockName = `blocked-${crypto.randomUUID()}`;
    const blockedHub = new TestBroadcastHub();
    const blockedChanName = `blocked-chan-${crypto.randomUUID()}`;
    let releaseBlocked!: () => void;
    void blockedLocks.request(
      blockedLockName,
      () =>
        new Promise<void>((resolve) => {
          releaseBlocked = resolve;
        }),
    );

    const waitingTab = createCoLocatedEngineCoordinator({
      channelName: blockedChanName,
      commandTimeoutMs: 40,
      createBroadcastChannel: (name) => blockedHub.create(name),
      createWorker: () => new InProcessCoLocatedWorker(),
      lockName: blockedLockName,
      locks: blockedLocks,
      openOptions,
      tabId: "timeout-queued",
    });
    waitingTab.start();
    await expect(waitingTab.querySnapshot()).rejects.toThrow(
      "Queued command querySnapshot timed out waiting for engine worker leader.",
    );

    // Forwarded command to a silent announced leader times out cleanly.
    const fakeLeaderChan = blockedHub.create(blockedChanName);
    fakeLeaderChan.postMessage({
      epoch: 1,
      latestRevision: 0,
      leaderId: "silent-leader",
      type: "leader-ready",
    });
    await waitUntil(() => waitingTab.getState().status === "follower");
    await expect(waitingTab.querySnapshot()).rejects.toThrow(
      "Forwarded command querySnapshot timed out awaiting leader reply.",
    );

    fakeLeaderChan.close();
    await waitingTab.close();
    releaseBlocked();
  });

  test("resets follower snapshot and revision cleanly after leader deleteDatabase()", async () => {
    const uninstallOpfs = installTestOpfs();
    const dbName = `co-located-delete-${crypto.randomUUID()}.sqlite3`;
    const openOptions: CoLocatedEngineOpenOptions = {
      cipher: "chacha20",
      dbName,
      key: TEST_KEY_HEX,
      persistence: "opfs-sahpool",
      scopeKey: "co-located-delete-sync",
    };

    try {
      const locks = new TestLockManager();
      const hub = new TestBroadcastHub();
      const lockName = `del-lock:${dbName}`;
      const channelName = `del-chan:${dbName}`;
      const followerSnapshots: CoLocatedCommandResult[] = [];

      const tab1 = createCoLocatedEngineCoordinator({
        channelName,
        createBroadcastChannel: (name) => hub.create(name),
        createWorker: () => new InProcessCoLocatedWorker(),
        lockName,
        locks,
        openOptions,
        tabId: "del-tab-1",
      });
      tab1.start();
      await waitUntil(
        () =>
          tab1.getState().status === "leader" &&
          tab1.getLatestSnapshot() !== null,
      );

      const tab2 = createCoLocatedEngineCoordinator({
        channelName,
        createBroadcastChannel: (name) => hub.create(name),
        createWorker: () => new InProcessCoLocatedWorker(),
        lockName,
        locks,
        onSnapshot: (snap) => followerSnapshots.push(snap),
        openOptions,
        tabId: "del-tab-2",
      });
      tab2.start();
      await waitUntil(() => tab2.getState().status === "follower");

      // Write 10 rows (durable revision = 1), observed on tab2.
      await tab1.upsertCheckpoints(makeCheckpoints(10, "ephemeral"));
      await waitUntil(() => tab2.getLatestSnapshot()?.revision === 1);
      expect(tab2.getLatestSnapshot()?.snapshot.totalCount).toBe(10);

      // Tab 1 deletes the encrypted OPFS database and broadcasts database-deleted.
      await tab1.deleteDatabase();

      // Tab 2 promotes, boots a fresh empty DB at revision 0, and replaces its stale snapshot!
      await waitUntil(
        () =>
          tab2.getState().status === "leader" &&
          tab2.getLatestSnapshot() !== null &&
          tab2.getLatestSnapshot()?.snapshot.totalCount === 0,
      );
      expect(tab2.getLatestSnapshot()?.revision).toBe(0);
      expect(followerSnapshots.at(-1)?.snapshot.totalCount).toBe(0);

      await tab2.deleteDatabase();
    } finally {
      uninstallOpfs();
    }
  });
});
