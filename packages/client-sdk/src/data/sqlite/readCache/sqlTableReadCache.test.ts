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
      "CREATE TABLE IF NOT EXISTS organization_founders (id TEXT PRIMARY KEY, val TEXT)",
    );
    const founders = createExecSqlTableReadCache<string>(
      "organization_founders",
    );
    const pins = createExecSqlTableReadCache<number>(
      "trusted_user_identity_pins",
    );

    const founderLookup1 = founders.get(db.execSql, "org-1");
    expect(founderLookup1.hit).toBe(false);
    if (founderLookup1.hit) throw new Error("Expected miss");
    founders.set(db.execSql, founderLookup1.epoch, "org-1", "v1");

    const pinLookup1 = pins.get(db.execSql, "u-1");
    expect(pinLookup1.hit).toBe(false);
    if (pinLookup1.hit) throw new Error("Expected miss");
    pins.set(db.execSql, pinLookup1.epoch, "u-1", 42);

    expect(founders.get(db.execSql, "org-1")).toEqual({
      hit: true,
      value: "v1",
    });
    expect(pins.get(db.execSql, "u-1")).toEqual({ hit: true, value: 42 });

    // Mutating organization_founders invalidates only its cache.
    await db.execSql(
      "INSERT INTO organization_founders (id, val) VALUES ('org-1', 'v2')",
    );
    expect(founders.get(db.execSql, "org-1").hit).toBe(false);
    expect(pins.get(db.execSql, "u-1")).toEqual({ hit: true, value: 42 });

    // Stale-read race: setting with the pre-write epoch is ignored.
    founders.set(db.execSql, founderLookup1.epoch, "org-1", "stale");
    expect(founders.get(db.execSql, "org-1").hit).toBe(false);

    // Schema reset invalidates all tracked tables.
    resetConnectionSchemaMemo(db.execSql);
    expect(pins.get(db.execSql, "u-1").hit).toBe(false);
  } finally {
    db.close();
  }
});

test("table read cache handles multi-statement SQL, comments, savepoints, triggers, and pragmas", async () => {
  const db = createTrackedNativeDb();
  try {
    await db.execSql(
      "CREATE TABLE IF NOT EXISTS organization_founders (id TEXT PRIMARY KEY, val TEXT); CREATE TABLE IF NOT EXISTS scratch (id TEXT PRIMARY KEY);",
    );
    const founders = createExecSqlTableReadCache<string>(
      "organization_founders",
    );

    // Multi-statement starting with SELECT still invalidates trailing DELETE.
    founders.set(db.execSql, founders.epoch(db.execSql), "org-1", "v1");
    await db.execSql("SELECT 1; DELETE FROM organization_founders;");
    expect(founders.get(db.execSql, "org-1").hit).toBe(false);

    // Multi-statement BEGIN; INSERT; COMMIT; invalidates and does not leak tx depth.
    founders.set(db.execSql, founders.epoch(db.execSql), "org-1", "v1");
    await db.execSql(
      "BEGIN; INSERT INTO organization_founders (id, val) VALUES ('org-2', 'v2'); COMMIT;",
    );
    expect(founders.get(db.execSql, "org-1").hit).toBe(false);
    expect(founders.epoch(db.execSql)).not.toBeNull();

    // Standalone SAVEPOINT opens an implicit transaction until RELEASE.
    founders.set(db.execSql, founders.epoch(db.execSql), "org-2", "v2");
    await db.execSql("SAVEPOINT mig_sp");
    expect(founders.get(db.execSql, "org-2")).toEqual({
      hit: false,
      epoch: null,
    });
    await db.execSql("RELEASE SAVEPOINT mig_sp");
    expect(founders.epoch(db.execSql)).not.toBeNull();

    // Leading SQL comments before BEGIN/COMMIT and DML are handled cleanly.
    await db.execSql("/* lead */ BEGIN");
    expect(founders.epoch(db.execSql)).toBeNull();
    await db.execSql("-- done\nCOMMIT");
    expect(founders.epoch(db.execSql)).not.toBeNull();

    founders.set(db.execSql, founders.epoch(db.execSql), "org-2", "v2");
    await db.execSql(
      "/* comment */ INSERT INTO organization_founders (id, val) VALUES ('org-3', 'v3')",
    );
    expect(founders.get(db.execSql, "org-2").hit).toBe(false);

    // Read-only PRAGMA preserves cache; mutating PRAGMA invalidates all tables.
    founders.set(db.execSql, founders.epoch(db.execSql), "org-3", "v3");
    await db.execSql("PRAGMA foreign_keys");
    expect(founders.get(db.execSql, "org-3")).toEqual({
      hit: true,
      value: "v3",
    });
    await db.execSql("PRAGMA foreign_keys = ON");
    expect(founders.get(db.execSql, "org-3").hit).toBe(false);
    founders.set(db.execSql, founders.epoch(db.execSql), "org-3", "v3");
    await db.execSql("PRAGMA foreign_keys(1)");
    expect(founders.get(db.execSql, "org-3").hit).toBe(false);

    // After CREATE TRIGGER, DML on another table conservatively invalidates caches.
    await db.execSql(
      "CREATE TRIGGER trg_scratch AFTER INSERT ON scratch BEGIN DELETE FROM organization_founders WHERE id = 'org-3'; END",
    );
    founders.set(db.execSql, founders.epoch(db.execSql), "org-3", "v3");
    await db.execSql("INSERT INTO scratch (id) VALUES ('s1')");
    expect(founders.get(db.execSql, "org-3").hit).toBe(false);
  } finally {
    db.close();
  }
});

test("table read cache bypasses open transactions and invalidates on rollback", async () => {
  const db = createTrackedNativeDb();
  try {
    await db.execSql(
      "CREATE TABLE IF NOT EXISTS organization_founders (id TEXT PRIMARY KEY, val TEXT)",
    );
    const founders = createExecSqlTableReadCache<string>(
      "organization_founders",
    );
    founders.set(db.execSql, founders.epoch(db.execSql), "org-1", "v1");
    expect(founders.get(db.execSql, "org-1")).toEqual({
      hit: true,
      value: "v1",
    });

    const runtime = getClientSQLitePersistenceRuntime(db.execSql);
    await expect(
      runtime.transaction(async () => {
        const inner = founders.get(db.execSql, "org-1");
        expect(inner).toEqual({ hit: false, epoch: null });
        if (inner.hit) throw new Error("Expected miss inside open transaction");
        founders.set(db.execSql, inner.epoch, "org-1", "uncommitted");
        await db.execSql(
          "INSERT INTO organization_founders (id, val) VALUES ('org-2', 'v2')",
        );
        throw new Error("force rollback");
      }),
    ).rejects.toThrow("force rollback");

    expect(founders.get(db.execSql, "org-1").hit).toBe(false);

    founders.set(db.execSql, founders.epoch(db.execSql), "org-1", "v1");
    await db.execSql("BEGIN");
    expect(founders.get(db.execSql, "org-1")).toEqual({
      hit: false,
      epoch: null,
    });
    await db.execSql("ROLLBACK");
    expect(founders.get(db.execSql, "org-1").hit).toBe(false);
  } finally {
    db.close();
  }
});

test("separate database connections have isolated caches and untracked adapters bypass cache", () => {
  const dbA = createTrackedNativeDb();
  const dbB = createTrackedNativeDb();
  const raw = createNativeTestExecSql();
  try {
    const cache = createExecSqlTableReadCache<string>("organization_founders");
    cache.set(dbA.execSql, cache.epoch(dbA.execSql), "org-1", "founder-a");
    expect(cache.get(dbA.execSql, "org-1")).toEqual({
      hit: true,
      value: "founder-a",
    });
    expect(cache.get(dbB.execSql, "org-1").hit).toBe(false);

    expect(cache.epoch(raw.execSql)).toBeNull();
    expect(cache.get(raw.execSql, "org-1")).toEqual({
      hit: false,
      epoch: null,
    });
    cache.set(raw.execSql, 0, "org-1", "never-cached");
    expect(cache.get(raw.execSql, "org-1")).toEqual({
      hit: false,
      epoch: null,
    });
  } finally {
    dbA.close();
    dbB.close();
    raw.close();
  }
});
