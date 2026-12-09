import { describe, expect, test } from "bun:test";
import { defaultCoreTransport } from "@tearleads/core/wasm";
import { createDatabaseWorkerClient } from "@tearleads/sqlite-worker/client";
import {
  closeDatabase,
  execDatabaseStatement,
  initDatabase,
} from "@tearleads/sqlite-worker/load-sqlite3";
import { registerDatabaseWorker } from "@tearleads/sqlite-worker/worker-core";
import {
  InProcessCoLocatedWorker,
  realSqliteWasmBackend,
  TestBroadcastHub,
  TestLockManager,
  waitUntil,
} from "./coLocatedEngine.testUtils";
import { createCoLocatedEngineCoordinator } from "./coLocatedEngineCoordinator";
import { createCoLocatedEngineWorkerHost } from "./coLocatedEngineWorker";
import { executeSqlBatchSync } from "./coLocatedStorageBridge";
import { type CoLocatedCheckpointEntry, isCrossTabMessage } from "./protocol";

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
    const coordinator = createCoLocatedEngineCoordinator({
      createBroadcastChannel: (name) => new TestBroadcastHub().create(name),
      createWorker: () => worker,
      locks: new TestLockManager(),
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

    // Exactly ONE coarse command crossed the worker boundary for 100 upserts + rev bump + 2 selects.
    expect(sentForBatch).toHaveLength(1);
    expect(sentForBatch[0]?.method).toBe("upsertCheckpoints");
    expect(upsertResult.sqlBatchCount).toBe(1);
    expect(upsertResult.sqlStatementCount).toBe(103);
    expect(upsertResult.revision).toBe(1);
    expect(upsertResult.dirtySlices).toEqual(["checkpoints"]);
    expect(upsertResult.snapshot.totalCount).toBe(100);
    expect(upsertResult.snapshot.entries).toEqual(entries);

    // Empty upsert is read-only and does not bump revision or mark slices dirty.
    const emptyUpsert = await coordinator.upsertCheckpoints([]);
    expect(emptyUpsert.revision).toBe(1);
    expect(emptyUpsert.dirtySlices).toEqual([]);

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
    expect(filtered.revision).toBe(2);
    expect(filtered.dirtySlices).toEqual([]);
    expect(filtered.snapshot.entries).toEqual([
      {
        key: "100%_raw/alpha",
        updatedAtMs: 1_700_000_999_000,
        valueText: "exact-prefix",
        version: 9,
      },
    ]);
    // Prefix-filtered query must NEVER overwrite cached unfiltered latestSnapshot.
    expect(coordinator.getLatestSnapshot()?.snapshot.totalCount).toBe(101);

    const afterDelete = await coordinator.deleteCheckpoint("100%_raw/alpha");
    expect(afterDelete.revision).toBe(3);
    expect(afterDelete.snapshot.totalCount).toBe(100);

    await coordinator.close();
  });

  test("rolls back atomically on mid-transaction SQL failure and recovers session after JS bridge throw", async () => {
    let mode: "normal" | "sql-error" | "js-throw" = "normal";
    const host = createCoLocatedEngineWorkerHost({
      backend: realSqliteWasmBackend,
      executeBatch: (db, batch) => {
        if (mode === "js-throw") {
          throw new Error("unexpected JS bridge exception");
        }
        if (mode !== "sql-error") {
          return executeSqlBatchSync(db, batch);
        }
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
      transport: defaultCoreTransport,
    });

    expect(
      (
        await host.dispatch({
          id: 1,
          method: "open",
          options: {
            cipher: "chacha20",
            dbName: `/co-located-rollback-${crypto.randomUUID()}.db`,
            key: TEST_KEY_HEX,
            persistence: "memory",
            scopeKey: "co-located-rollback",
          },
        })
      ).ok,
    ).toBe(true);
    expect((await host.dispatch({ id: 2, method: "ensureSchema" })).ok).toBe(
      true,
    );
    expect(
      (
        await host.dispatch({
          entries: makeCheckpoints(2, "stable"),
          id: 3,
          method: "upsertCheckpoints",
        })
      ).ok,
    ).toBe(true);

    // 1. Mid-transaction SQL failure rolls back both rows and engine_meta.revision.
    mode = "sql-error";
    const sqlFailed = await host.dispatch({
      entries: makeCheckpoints(2, "rolled-back"),
      id: 4,
      method: "upsertCheckpoints",
    });
    expect(sqlFailed.ok).toBe(false);

    // 2. Unexpected JS exception inside executeBatch still resets Rust session to Idle.
    mode = "js-throw";
    const jsFailed = await host.dispatch({
      entries: makeCheckpoints(1, "thrown"),
      id: 5,
      method: "upsertCheckpoints",
    });
    expect(jsFailed.ok).toBe(false);

    mode = "normal";
    const snapshotResp = await host.dispatch({
      id: 6,
      method: "querySnapshot",
    });
    expect(snapshotResp.ok).toBe(true);
    if (!snapshotResp.ok || snapshotResp.payload.kind !== "command") {
      throw new Error("Expected snapshot command payload.");
    }
    expect(snapshotResp.payload.result.revision).toBe(1);
    expect(snapshotResp.payload.result.snapshot.totalCount).toBe(2);
    expect(
      snapshotResp.payload.result.snapshot.entries.map((entry) => entry.key),
    ).toEqual(["stable/0000", "stable/0001"]);

    await host.dispatch({ id: 7, method: "close" });
  });

  test("co-located sync trampoline sends 103x fewer worker messages than legacy per-statement SQL proxy", async () => {
    const ROW_COUNT = 100;
    const ROUNDS = 5;
    const entries = makeCheckpoints(ROW_COUNT, "bench");

    const coLocatedWorker = new InProcessCoLocatedWorker();
    const coordinator = createCoLocatedEngineCoordinator({
      createBroadcastChannel: (name) => new TestBroadcastHub().create(name),
      createWorker: () => coLocatedWorker,
      locks: new TestLockManager(),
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

    const coLocatedMessagesBefore = coLocatedWorker.sentRequests.length;
    for (let r = 0; r < ROUNDS; r += 1) {
      const res = await coordinator.upsertCheckpoints(entries);
      expect(res.snapshot.totalCount).toBe(ROW_COUNT);
    }
    const coLocatedMessages =
      coLocatedWorker.sentRequests.length - coLocatedMessagesBefore;
    await coordinator.close();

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

    legacyMessages = 0;
    for (let r = 0; r < ROUNDS; r += 1) {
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
    }
    const legacyBatchMessages = legacyMessages;

    await legacyClient.close();
    legacyClient.destroy();
    unregisterLegacy();
    channel.port1.close();
    channel.port2.close();

    // 5 rounds: 5 coarse messages vs 5 * 103 = 515 per-statement messages (103x fewer IPC hops).
    expect(coLocatedMessages).toBe(ROUNDS);
    expect(legacyBatchMessages).toBe(ROUNDS * (ROW_COUNT + 3));
  });

  test("validates cross-tab payloads and supports executeSqlBatchSync without db.prepare", async () => {
    expect(isCrossTabMessage(null)).toBe(false);
    expect(isCrossTabMessage({ type: "leader-ready", leaderId: "x" })).toBe(
      false,
    );
    expect(
      isCrossTabMessage({
        command: {
          entries: [{ key: "k", updatedAtMs: 1.5, valueText: "v", version: 1 }],
          method: "upsertCheckpoints",
        },
        requestId: "r1",
        senderId: "s1",
        type: "command",
      }),
    ).toBe(false);
    expect(
      isCrossTabMessage({ epoch: 1, leaderId: "t1", type: "database-deleted" }),
    ).toBe(true);

    // Backend exposing exec() without prepare() exercises the fallback batch path.
    const noPrepareBackend = {
      ...realSqliteWasmBackend,
      async open(opts: Parameters<typeof realSqliteWasmBackend.open>[0]) {
        const db = await realSqliteWasmBackend.open(opts);
        return {
          ...(db.changes
            ? { changes: (t?: boolean) => db.changes?.(t) ?? 0 }
            : {}),
          close: () => db.close(),
          exec: db.exec.bind(db),
        };
      },
    };
    const host = createCoLocatedEngineWorkerHost({
      backend: noPrepareBackend,
      transport: defaultCoreTransport,
    });
    expect(
      (
        await host.dispatch({
          id: 1,
          method: "open",
          options: {
            cipher: "chacha20",
            dbName: `/no-prepare-${crypto.randomUUID()}.db`,
            key: TEST_KEY_HEX,
            persistence: "memory",
            scopeKey: "no-prepare",
          },
        })
      ).ok,
    ).toBe(true);
    expect((await host.dispatch({ id: 2, method: "ensureSchema" })).ok).toBe(
      true,
    );
    const res = await host.dispatch({
      entries: makeCheckpoints(3, "fallback"),
      id: 3,
      method: "upsertCheckpoints",
    });
    expect(res.ok).toBe(true);
    if (res.ok && res.payload.kind === "command") {
      expect(res.payload.result.snapshot.totalCount).toBe(3);
    }
    await host.dispatch({ id: 4, method: "close" });
  });
});
