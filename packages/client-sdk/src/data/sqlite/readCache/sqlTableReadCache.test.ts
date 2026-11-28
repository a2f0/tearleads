import { expect, test } from "bun:test";
import { createNativeTestExecSql } from "@tearleads/test-utils";
import { createExecSql, resetConnectionSchemaMemo } from "../sqlExec";
import { getClientSQLitePersistenceRuntime } from "../sqlitePersistenceRuntime";
import { createExecSqlTableReadCache } from "./execSqlTableReadCache";

function createTrackedNativeDb() {
  const raw = createNativeTestExecSql();
  const execSql = createExecSql({
    async exec({ sql, bind, rowMode }) {
      const rows =
        rowMode === "array"
          ? await raw.execSql(sql, bind, { rowMode: "array" })
          : await raw.execSql(sql, bind);
      return { rows };
    },
  });
  return { close: raw.close, execSql };
}

test("table read cache hits outside transactions and invalidates on DML to that table only", async () => {
  const db = createTrackedNativeDb();
  try {
    await db.execSql(
      "CREATE TABLE IF NOT EXISTS principal_policy_checkpoints (id TEXT PRIMARY KEY, val TEXT)",
    );
    const checkpoints = createExecSqlTableReadCache<string>(
      "principal_policy_checkpoints",
    );
    const sequence = createExecSqlTableReadCache<number>(
      "document_discovery_sequence",
    );

    const cpLookup1 = checkpoints.get(db.execSql, "k1");
    expect(cpLookup1.hit).toBe(false);
    if (cpLookup1.hit) {
      throw new Error("Expected initial checkpoint lookup miss");
    }
    checkpoints.set(db.execSql, cpLookup1.epoch, "k1", "v1");

    const seqLookup1 = sequence.get(db.execSql, "gen");
    expect(seqLookup1.hit).toBe(false);
    if (seqLookup1.hit) {
      throw new Error("Expected initial sequence lookup miss");
    }
    sequence.set(db.execSql, seqLookup1.epoch, "gen", 42);

    expect(checkpoints.get(db.execSql, "k1")).toEqual({
      hit: true,
      value: "v1",
    });
    expect(sequence.get(db.execSql, "gen")).toEqual({ hit: true, value: 42 });

    // Mutating principal_policy_checkpoints invalidates only its cache.
    await db.execSql(
      "INSERT INTO principal_policy_checkpoints (id, val) VALUES ('k1', 'v2')",
    );
    expect(checkpoints.get(db.execSql, "k1").hit).toBe(false);
    expect(sequence.get(db.execSql, "gen")).toEqual({ hit: true, value: 42 });

    // Stale-read race: setting with the pre-write epoch is ignored.
    checkpoints.set(db.execSql, cpLookup1.epoch, "k1", "stale");
    expect(checkpoints.get(db.execSql, "k1").hit).toBe(false);

    // Schema reset invalidates all tracked tables.
    resetConnectionSchemaMemo(db.execSql);
    expect(sequence.get(db.execSql, "gen").hit).toBe(false);
  } finally {
    db.close();
  }
});

test("table read cache bypasses open transactions and invalidates on rollback", async () => {
  const db = createTrackedNativeDb();
  try {
    await db.execSql(
      "CREATE TABLE IF NOT EXISTS document_discovery_sequence (id TEXT PRIMARY KEY, generation INTEGER)",
    );
    const sequence = createExecSqlTableReadCache<number>(
      "document_discovery_sequence",
    );
    const epoch0 = sequence.epoch(db.execSql);
    sequence.set(db.execSql, epoch0, "inv", 7);
    expect(sequence.get(db.execSql, "inv")).toEqual({ hit: true, value: 7 });

    const runtime = getClientSQLitePersistenceRuntime(db.execSql);
    await expect(
      runtime.transaction(async () => {
        // Inside an open transaction, reads miss and writes are not cached.
        const inner = sequence.get(db.execSql, "inv");
        expect(inner).toEqual({ hit: false, epoch: null });
        if (inner.hit) {
          throw new Error("Expected miss inside open transaction");
        }
        sequence.set(db.execSql, inner.epoch, "inv", 99);
        await db.execSql(
          "INSERT INTO document_discovery_sequence (id, generation) VALUES ('requests', 99)",
        );
        throw new Error("force rollback");
      }),
    ).rejects.toThrow("force rollback");

    // After rollback, stale pre-tx value is gone and uncommitted 99 is absent.
    expect(sequence.get(db.execSql, "inv").hit).toBe(false);

    // Raw SQL BEGIN/ROLLBACK also suppresses cache and invalidates.
    const epochAfter = sequence.epoch(db.execSql);
    sequence.set(db.execSql, epochAfter, "inv", 7);
    await db.execSql("BEGIN");
    expect(sequence.get(db.execSql, "inv")).toEqual({
      hit: false,
      epoch: null,
    });
    await db.execSql("ROLLBACK");
    expect(sequence.get(db.execSql, "inv").hit).toBe(false);
  } finally {
    db.close();
  }
});

test("separate database connections have isolated caches", async () => {
  const dbA = createTrackedNativeDb();
  const dbB = createTrackedNativeDb();
  try {
    const cache = createExecSqlTableReadCache<string>(
      "access_manifest_checkpoints",
    );
    cache.set(dbA.execSql, cache.epoch(dbA.execSql), "doc-1", "hash-a");
    expect(cache.get(dbA.execSql, "doc-1")).toEqual({
      hit: true,
      value: "hash-a",
    });
    expect(cache.get(dbB.execSql, "doc-1").hit).toBe(false);
  } finally {
    dbA.close();
    dbB.close();
  }
});

test("untracked raw execSql adapters bypass the table read cache", () => {
  const raw = createNativeTestExecSql();
  try {
    const cache = createExecSqlTableReadCache<string>(
      "principal_policy_checkpoints",
    );
    expect(cache.epoch(raw.execSql)).toBeNull();
    expect(cache.get(raw.execSql, "k1")).toEqual({ hit: false, epoch: null });
    cache.set(raw.execSql, 0, "k1", "never-cached");
    expect(cache.get(raw.execSql, "k1")).toEqual({ hit: false, epoch: null });
  } finally {
    raw.close();
  }
});
