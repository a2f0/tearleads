import { describe, expect, test } from "bun:test";
import { createDatabaseWorkerClient } from "@tearleads/sqlite-worker/client";
import {
  closeDatabase,
  execDatabaseStatement,
  initDatabase,
} from "@tearleads/sqlite-worker/load-sqlite3";
import { registerDatabaseWorker } from "@tearleads/sqlite-worker/worker-core";
import {
  InProcessCoLocatedWorker,
  installTestOpfs,
  realSqliteWasmBackend,
  TestBroadcastHub,
  type TestChannelEndpoint,
  TestLockManager,
  waitUntil,
} from "./coLocatedEngine.testUtils";
import { createCoLocatedEngineCoordinator } from "./coLocatedEngineCoordinator";
import { createCoLocatedEngineWorkerHost } from "./coLocatedEngineWorker";
import { executeSqlBatchSync } from "./coLocatedStorageBridge";
import type {
  CoLocatedCheckpointEntry,
  CoLocatedCommandResult,
  CoLocatedEngineOpenOptions,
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

describe("co-located engine worker (real @tearleads/core WASM + ChaCha20 sqlite3.wasm)", () => {
  test("executes a 100-row atomic upsert + snapshot readback with one coarse worker hop and zero SQL postMessage", async () => {
    const worker = new InProcessCoLocatedWorker();
    const locks = new TestLockManager();
    const hub = new TestBroadcastHub();
    const coordinator = createCoLocatedEngineCoordinator({
      createBroadcastChannel: (name) => hub.create(name),
      createWorker: () => worker,
      locks,
      openOptions: {
        cipher: "chacha20",
        dbName: `/co-located-single-hop-${crypto.randomUUID()}.db`,
        key: TEST_KEY_HEX,
        persistence: "memory",
        scopeKey: "co-located-single-hop",
      },
      tabId: "tab-leader",
    });

    coordinator.start();
    await waitUntil(
      () =>
        coordinator.getState().status === "leader" &&
        coordinator.getLatestSnapshot() !== null,
    );

    const entries = makeCheckpoints(100, "sync");
    const sentBeforeBatch = worker.sentRequests.length;
    const upsertResult = await coordinator.upsertCheckpoints(entries);
    const sentForBatch = worker.sentRequests.slice(sentBeforeBatch);

    // Exactly ONE coarse command crossed the worker boundary for 101 SQL statements.
    expect(sentForBatch).toHaveLength(1);
    expect(sentForBatch[0]?.method).toBe("upsertCheckpoints");
    expect(upsertResult.sqlBatchCount).toBe(1);
    expect(upsertResult.sqlStatementCount).toBe(101);
    expect(upsertResult.revision).toBe(2);
    expect(upsertResult.dirtySlices).toEqual(["checkpoints"]);
    expect(upsertResult.snapshot.totalCount).toBe(100);
    expect(upsertResult.snapshot.entries).toEqual(entries);

    // Wildcard-safe prefix filter (`%` and `_` are matched literally).
    await coordinator.upsertCheckpoints([
      {
        key: "100%_raw/alpha",
        updatedAtMs: 1_700_000_999_000,
        valueText: "exact-prefix",
        version: 9,
      },
    ]);
    const filtered = await coordinator.querySnapshot("100%_");
    expect(filtered.revision).toBe(3);
    expect(filtered.dirtySlices).toEqual([]);
    expect(filtered.snapshot.entries).toEqual([
      {
        key: "100%_raw/alpha",
        updatedAtMs: 1_700_000_999_000,
        valueText: "exact-prefix",
        version: 9,
      },
    ]);

    const afterDelete = await coordinator.deleteCheckpoint("100%_raw/alpha");
    expect(afterDelete.revision).toBe(4);
    expect(afterDelete.snapshot.totalCount).toBe(100);

    await coordinator.close();
  });

  test("rolls back atomically on mid-transaction SQL failure without advancing revision", async () => {
    let injectFailureOnBatch = false;
    const host = createCoLocatedEngineWorkerHost({
      backend: realSqliteWasmBackend,
      executeBatch: (db, batch) => {
        if (!injectFailureOnBatch) {
          return executeSqlBatchSync(db, batch);
        }
        // Inject a failing statement mid-transaction to prove ROLLBACK undoes earlier writes.
        const [firstQuery] = batch.queries;
        if (!firstQuery) {
          throw new Error("Expected at least one SQL query in batch.");
        }
        return executeSqlBatchSync(db, {
          ...batch,
          queries: [
            firstQuery,
            {
              ...firstQuery,
              batchBindings: [],
              bindings: [],
              sql: "INSERT INTO nonexistent_table_to_force_rollback VALUES (1)",
            },
          ],
        });
      },
    });

    const opened = await host.dispatch({
      id: 1,
      method: "open",
      options: {
        cipher: "chacha20",
        dbName: `/co-located-rollback-${crypto.randomUUID()}.db`,
        key: TEST_KEY_HEX,
        persistence: "memory",
        scopeKey: "co-located-rollback",
      },
    });
    expect(opened.ok).toBe(true);

    const schema = await host.dispatch({ id: 2, method: "ensureSchema" });
    expect(schema.ok).toBe(true);

    const committed = await host.dispatch({
      entries: makeCheckpoints(2, "stable"),
      id: 3,
      method: "upsertCheckpoints",
    });
    expect(committed.ok).toBe(true);

    injectFailureOnBatch = true;
    const failed = await host.dispatch({
      entries: [
        {
          key: "rolled-back/0",
          updatedAtMs: 1_700_000_500_000,
          valueText: "must-not-persist",
          version: 1,
        },
        {
          key: "rolled-back/1",
          updatedAtMs: 1_700_000_500_001,
          valueText: "must-not-persist",
          version: 2,
        },
      ],
      id: 4,
      method: "upsertCheckpoints",
    });
    expect(failed.ok).toBe(false);

    injectFailureOnBatch = false;
    const snapshotResp = await host.dispatch({
      id: 5,
      method: "querySnapshot",
    });
    expect(snapshotResp.ok).toBe(true);
    if (!snapshotResp.ok || snapshotResp.payload.kind !== "command") {
      throw new Error("Expected snapshot command payload.");
    }
    // Revision stayed at 2 (ensureSchema=1, first upsert=2) and zero rolled-back rows exist.
    expect(snapshotResp.payload.result.revision).toBe(2);
    expect(snapshotResp.payload.result.snapshot.totalCount).toBe(2);
    expect(
      snapshotResp.payload.result.snapshot.entries.map((entry) => entry.key),
    ).toEqual(["stable/0000", "stable/0001"]);

    await host.dispatch({ id: 6, method: "close" });
  });

  test("persists encrypted ChaCha20 OPFS data across close, reopen, and multi-tab leader crash failover", async () => {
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
      const tab1Snapshots: CoLocatedCommandResult[] = [];
      const tab2Snapshots: CoLocatedCommandResult[] = [];
      const tab1Refs: {
        channel: TestChannelEndpoint | null;
        worker: InProcessCoLocatedWorker | null;
      } = { channel: null, worker: null };
      let tab2WorkerCount = 0;

      const tab1 = createCoLocatedEngineCoordinator({
        channelName,
        createBroadcastChannel: (name) => {
          const endpoint = hub.create(name);
          tab1Refs.channel = endpoint;
          return endpoint;
        },
        createWorker: () => {
          const worker = new InProcessCoLocatedWorker();
          tab1Refs.worker = worker;
          return worker;
        },
        lockName,
        locks,
        onSnapshot: (snap) => tab1Snapshots.push(snap),
        openOptions,
        tabId: "tab-1",
      });

      tab1.start();
      await waitUntil(() => tab1.getState().status === "leader");

      const tab2 = createCoLocatedEngineCoordinator({
        channelName,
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
      // Follower never spawned a Dedicated Worker or touched OPFS handles.
      expect(tab2WorkerCount).toBe(0);

      // Follower forwards a coarse 25-row batch to Leader; both tabs observe the snapshot.
      const batchFromFollower = makeCheckpoints(25, "opfs");
      const followerResult = await tab2.upsertCheckpoints(batchFromFollower);
      expect(followerResult.snapshot.totalCount).toBe(25);
      expect(followerResult.sqlBatchCount).toBe(1);
      expect(followerResult.sqlStatementCount).toBe(26);
      await waitUntil(() =>
        tab2Snapshots.some((snap) => snap.snapshot.totalCount === 25),
      );
      expect(
        tab1Snapshots.some((snap) => snap.snapshot.totalCount === 25),
      ).toBe(true);

      // Simulate Tab 1 graceful/abrupt departure releasing OPFS handles + Web Lock:
      // Close Tab 1's worker so SAHPool pauses handles (mirroring browser worker teardown),
      // drop Tab 1's channel, and force-release its Web Lock.
      await tab1.close();
      expect(tab1Refs.worker?.terminated).toBe(true);
      expect(tab1Refs.channel?.closed).toBe(true);

      // Tab 2 is automatically promoted via Web Locks, spawns ONE Dedicated Worker,
      // reopens the encrypted OPFS database, and sees all 25 persisted rows intact!
      await waitUntil(() => tab2.getState().status === "leader");
      expect(tab2WorkerCount).toBe(1);

      const persisted = await tab2.querySnapshot();
      expect(persisted.snapshot.totalCount).toBe(25);
      expect(persisted.snapshot.entries).toEqual(batchFromFollower);

      // Tab 2 can immediately commit new writes as the new leader.
      const afterFailoverWrite = await tab2.upsertCheckpoints([
        {
          key: "opfs/after-failover",
          updatedAtMs: 1_700_000_888_000,
          valueText: "promoted-leader-ok",
          version: 1,
        },
      ]);
      expect(afterFailoverWrite.snapshot.totalCount).toBe(26);

      await tab2.deleteDatabase();
    } finally {
      uninstallOpfs();
    }
  });

  test("head-to-head benchmark: co-located sync trampoline eliminates 100x per-statement worker hops", async () => {
    const ROW_COUNT = 100;
    const ROUNDS = 5;
    const entries = makeCheckpoints(ROW_COUNT, "bench");

    // 1. Co-located Engine Dedicated Worker (1 coarse message per 101-statement transaction).
    const coLocatedWorker = new InProcessCoLocatedWorker();
    const locks = new TestLockManager();
    const hub = new TestBroadcastHub();
    const coordinator = createCoLocatedEngineCoordinator({
      createBroadcastChannel: (name) => hub.create(name),
      createWorker: () => coLocatedWorker,
      locks,
      openOptions: {
        cipher: "chacha20",
        dbName: `/bench-co-located-${crypto.randomUUID()}.db`,
        key: TEST_KEY_HEX,
        persistence: "memory",
        scopeKey: "bench-co-located",
      },
    });
    coordinator.start();
    await waitUntil(
      () =>
        coordinator.getState().status === "leader" &&
        coordinator.getLatestSnapshot() !== null,
    );

    // Warmup both paths once before timing.
    await coordinator.upsertCheckpoints(entries);

    const coLocatedMessagesBefore = coLocatedWorker.sentRequests.length;
    const coLocatedStart = performance.now();
    for (let r = 0; r < ROUNDS; r += 1) {
      const res = await coordinator.upsertCheckpoints(entries);
      expect(res.snapshot.totalCount).toBe(ROW_COUNT);
    }
    const coLocatedMs = performance.now() - coLocatedStart;
    const coLocatedMessages =
      coLocatedWorker.sentRequests.length - coLocatedMessagesBefore;
    await coordinator.close();

    // 2. Legacy per-statement SQL proxy over MessageChannel (103 messages per 100-row tx).
    const channel = new MessageChannel();
    let legacyMessages = 0;
    const originalPost = channel.port1.postMessage.bind(channel.port1);
    channel.port1.postMessage = (message: unknown) => {
      legacyMessages += 1;
      originalPost(message);
    };
    channel.port1.start();
    channel.port2.start();
    let legacyDb: Awaited<ReturnType<typeof initDatabase>> | null = null;
    const unregisterLegacy = registerDatabaseWorker(channel.port2, {
      onClose: async () => {
        await closeDatabase(legacyDb);
        legacyDb = null;
      },
      onExec: (execOptions) => {
        if (!legacyDb) {
          throw new Error("Legacy benchmark DB not initialized.");
        }
        return execDatabaseStatement(legacyDb, execOptions);
      },
      onInit: async (initOptions) => {
        legacyDb = await initDatabase(initOptions);
      },
    });
    const legacyClient = createDatabaseWorkerClient(channel.port1);
    await legacyClient.init({
      cipher: "chacha20",
      dbName: `/bench-legacy-${crypto.randomUUID()}.db`,
      key: TEST_KEY_HEX,
      persistence: "memory",
    });
    await legacyClient.exec({
      sql: `CREATE TABLE IF NOT EXISTS engine_checkpoints (
        checkpoint_key TEXT PRIMARY KEY NOT NULL,
        value_text TEXT NOT NULL,
        version INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      )`,
    });

    const runLegacyRound = async () => {
      await legacyClient.exec({ sql: "BEGIN" });
      for (const entry of entries) {
        await legacyClient.exec({
          bind: [entry.key, entry.valueText, entry.version, entry.updatedAtMs],
          sql: `INSERT INTO engine_checkpoints (checkpoint_key, value_text, version, updated_at_ms)
                VALUES (?1, ?2, ?3, ?4)
                ON CONFLICT(checkpoint_key) DO UPDATE SET
                  value_text = excluded.value_text,
                  version = excluded.version,
                  updated_at_ms = excluded.updated_at_ms`,
        });
      }
      const selectResult = await legacyClient.exec({
        rowMode: "object",
        sql: "SELECT checkpoint_key, value_text, version, updated_at_ms FROM engine_checkpoints ORDER BY checkpoint_key ASC",
      });
      await legacyClient.exec({ sql: "COMMIT" });
      expect(selectResult.rows).toHaveLength(ROW_COUNT);
    };

    await runLegacyRound();
    legacyMessages = 0;
    const legacyStart = performance.now();
    for (let r = 0; r < ROUNDS; r += 1) {
      await runLegacyRound();
    }
    const legacyMs = performance.now() - legacyStart;
    const legacyBatchMessages = legacyMessages;

    await legacyClient.close();
    legacyClient.destroy();
    unregisterLegacy();
    channel.port1.close();
    channel.port2.close();

    // 5 rounds: 5 coarse messages vs 5 * 103 = 515 per-statement messages (103x fewer IPC hops).
    expect(coLocatedMessages).toBe(ROUNDS);
    expect(legacyBatchMessages).toBe(ROUNDS * (ROW_COUNT + 3));
    expect(coLocatedMs).toBeGreaterThan(0);
    expect(legacyMs).toBeGreaterThan(0);
  });
});
