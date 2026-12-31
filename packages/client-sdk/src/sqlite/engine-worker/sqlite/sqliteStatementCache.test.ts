import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  closeDatabase,
  deleteDatabase,
  initDatabase,
  loadSqlite3,
} from "@tearleads/sqlite-worker/load-sqlite3";
import { createSqliteWasmCoLocatedBackend } from "./coLocatedSqliteWasmBackend";
import {
  type CacheableSqliteStatement,
  classifySql,
  SqliteStatementCache,
} from "./sqliteStatementCache";

type RawDb = Awaited<ReturnType<typeof initDatabase>>;
type RawStatement = ReturnType<RawDb["prepare"]>;

const KEY = "a".repeat(64);
let db: RawDb;
let prepared: RawStatement[];
let cache: SqliteStatementCache;

function newCache(capacity?: number): SqliteStatementCache {
  return new SqliteStatementCache((sql) => {
    const statement = db.prepare(sql);
    prepared.push(statement);
    return statement;
  }, capacity);
}

/** What `oo1.DB.exec` returns for the same statement, as the reference. */
type Bind = (string | number | bigint | Uint8Array | null)[];

function execUncached(sql: string, bind?: Bind) {
  const columnNames: string[] = [];
  const resultRows: (string | number | bigint | Uint8Array | null)[][] = [];
  db.exec(sql, {
    ...(bind ? { bind } : {}),
    columnNames,
    resultRows,
    rowMode: "array",
  });
  return { columnNames, resultRows };
}

function runCached(sql: string, bind?: Bind) {
  const columnNames: string[] = [];
  const resultRows = cache.run(sql, bind, columnNames);
  return { columnNames, resultRows };
}

describe("classifySql", () => {
  test("caches single data statements only", () => {
    for (const sql of [
      "SELECT 1",
      "  select * from t where id = ?1 ;\n",
      "INSERT INTO t VALUES (?1, ?2)",
      "UPDATE t SET name = ?1",
      "DELETE FROM t",
      "REPLACE INTO t VALUES (1, 'a')",
      "WITH c AS (SELECT 1) SELECT * FROM c",
    ]) {
      expect([sql, classifySql(sql)]).toEqual([sql, "cacheable"]);
    }
    for (const sql of [
      "BEGIN",
      "begin immediate",
      "COMMIT",
      "END",
      "SAVEPOINT sp",
      "RELEASE SAVEPOINT sp",
    ]) {
      expect([sql, classifySql(sql)]).toEqual([sql, "transaction"]);
    }
    for (const sql of [
      "CREATE TABLE x (a)",
      "ALTER TABLE t ADD COLUMN c",
      "DROP TABLE t",
      "PRAGMA user_version",
      "ROLLBACK",
      "ROLLBACK TO sp",
      "VACUUM",
      "ATTACH DATABASE 'x' AS y",
      "EXPLAIN SELECT 1",
      "SELECT 1; SELECT 2",
      "INSERT INTO t VALUES (1, 'a'); DROP TABLE t",
      "SELECT ';'",
      "-- comment\nSELECT 1",
      "/* comment */ SELECT 1",
      "(SELECT 1)",
      "",
      " ; ",
    ]) {
      expect([sql, classifySql(sql)]).toEqual([sql, "other"]);
    }
  });
});

describe("SqliteStatementCache over sqlite3.wasm", () => {
  beforeEach(async () => {
    db = await initDatabase({
      cipher: "chacha20",
      dbName: `stmt-cache-${crypto.randomUUID()}`,
      key: KEY,
    });
    prepared = [];
    cache = newCache();
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
  });

  afterEach(async () => {
    cache.clear();
    await closeDatabase(db);
  });

  test("reuses one prepared statement and matches uncached exec", () => {
    for (let id = 1; id <= 50; id += 1) {
      expect(
        runCached("INSERT INTO t (id, name) VALUES (?1, ?2)", [id, `n${id}`]),
      ).toEqual({ columnNames: [], resultRows: [] });
    }
    expect(prepared.length).toBe(1);
    expect(cache.size).toBe(1);
    for (const [sql, bind] of [
      ["SELECT id, name FROM t WHERE id <= ?1 ORDER BY id", [3]],
      ["SELECT id, name FROM t WHERE id > ?1", [1000]],
      [
        "SELECT COUNT(*) AS n, NULL AS missing, x'00ff' AS raw FROM t",
        undefined,
      ],
      ["SELECT 9007199254740993 AS big, 1.5 AS real", undefined],
      ["SELECT ?1 AS unbound_is_null", undefined],
      ["UPDATE t SET name = 'z' WHERE id = ?1 RETURNING id, name", [2]],
    ] as const) {
      const bindings = bind ? [...bind] : undefined;
      const expected = execUncached(sql, bindings);
      expect(runCached(sql, bindings)).toEqual(expected);
      expect(runCached(sql, bindings)).toEqual(expected);
    }
    expect(prepared.length).toBe(7);
    // Bindings given to a statement without parameters are ignored, as exec does.
    expect(runCached("SELECT COUNT(*) AS n FROM t", [1])).toEqual(
      execUncached("SELECT COUNT(*) AS n FROM t", [1]),
    );
  });

  test("a cached statement keeps no bound values", async () => {
    const sqlite3 = await loadSqlite3();
    const secret = "correct horse battery staple";
    runCached("INSERT INTO t (id, name) VALUES (?1, ?2)", [1, secret]);
    runCached("SELECT id FROM t WHERE name = ?1", [secret]);
    expect(prepared.length).toBe(2);
    for (const statement of prepared) {
      if (statement.pointer === undefined) {
        throw new Error("a cached statement was finalized");
      }
      const expanded = sqlite3.capi.sqlite3_expanded_sql(statement.pointer);
      expect(expanded).not.toContain(secret);
      expect(expanded).toContain("NULL");
    }
  });

  test("blob and 64-bit integer bindings are copied, not kept", async () => {
    const sqlite3 = await loadSqlite3();
    db.exec("CREATE TABLE b (id INTEGER PRIMARY KEY, big INTEGER, raw BLOB)");
    const insert = "INSERT INTO b (id, big, raw) VALUES (?1, ?2, ?3)";
    const big = 9007199254740993n;
    for (let id = 1; id <= 3; id += 1) {
      // The host passes a view of a request frame that it wipes right after.
      const raw = Uint8Array.of(0xde, 0xad, 0xbe, 0xef, id);
      runCached(insert, [id, big + BigInt(id), raw]);
      raw.fill(0);
    }
    expect(prepared.length).toBe(1);
    const expanded = sqlite3.capi.sqlite3_expanded_sql(
      prepared[0]?.pointer ?? 0,
    );
    expect(expanded).toBe(
      "INSERT INTO b (id, big, raw) VALUES (NULL, NULL, NULL)",
    );
    const select = "SELECT id, big, raw FROM b WHERE big > ?1 ORDER BY id";
    const expected = [1, 2, 3].map((id) => [
      id,
      big + BigInt(id),
      Uint8Array.of(0xde, 0xad, 0xbe, 0xef, id),
    ]);
    expect(runCached(select, [big]).resultRows).toEqual(expected);
    expect(runCached(select, [big]).resultRows).toEqual(expected);
    expect(execUncached(select, [big]).resultRows).toEqual(expected);
  });

  test("a statement that fails is finalized, not kept", () => {
    runCached("INSERT INTO t (id, name) VALUES (?1, ?2)", [1, "a"]);
    expect(cache.size).toBe(1);
    expect(() =>
      runCached("INSERT INTO t (id, name) VALUES (?1, ?2)", [1, "secret"]),
    ).toThrow(/UNIQUE constraint failed/);
    expect(cache.size).toBe(0);
    expect(prepared[0]?.pointer).toBeUndefined();
    expect(() =>
      runCached("INSERT INTO t (id, name) VALUES (?1, ?2)", [2, null]),
    ).toThrow(/NOT NULL constraint failed/);
    expect(() =>
      runCached("INSERT INTO t (id, name) VALUES (?1, ?2)", [3, "c", "extra"]),
    ).toThrow();
    expect(cache.size).toBe(0);
    expect(prepared.every((statement) => statement.pointer === undefined)).toBe(
      true,
    );
    runCached("INSERT INTO t (id, name) VALUES (?1, ?2)", [2, "b"]);
    expect(runCached("SELECT id, name FROM t ORDER BY id").resultRows).toEqual([
      [1, "a"],
      [2, "b"],
    ]);
    expect(() => runCached("SELECT nope FROM t")).toThrow(/no such column/);
    expect(cache.size).toBe(2);
  });

  test("evicts and finalizes the least recently used statement", () => {
    cache = newCache(2);
    runCached("SELECT 1");
    runCached("SELECT 2");
    runCached("SELECT 1");
    runCached("SELECT 3");
    expect(cache.size).toBe(2);
    expect(
      prepared.map((statement) => statement.pointer !== undefined),
    ).toEqual([true, false, true]);
    runCached("SELECT 1");
    expect(prepared.length).toBe(3);
    runCached("SELECT 2");
    expect(prepared.length).toBe(4);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(prepared.every((statement) => statement.pointer === undefined)).toBe(
      true,
    );
  });

  test("a cached statement follows schema changes made behind it", () => {
    runCached("INSERT INTO t (id, name) VALUES (?1, ?2)", [1, "a"]);
    expect(runCached("SELECT * FROM t")).toEqual({
      columnNames: ["id", "name"],
      resultRows: [[1, "a"]],
    });
    db.exec("ALTER TABLE t ADD COLUMN extra TEXT DEFAULT 'x'");
    expect(runCached("SELECT * FROM t")).toEqual(
      execUncached("SELECT * FROM t"),
    );
    expect(runCached("SELECT * FROM t").columnNames).toEqual([
      "id",
      "name",
      "extra",
    ]);
    runCached("INSERT INTO t (id, name) VALUES (?1, ?2)", [2, "b"]);
    db.exec("DROP TABLE t; CREATE TABLE t (only_column TEXT)");
    expect(runCached("SELECT * FROM t")).toEqual({
      columnNames: ["only_column"],
      resultRows: [],
    });
    expect(() =>
      runCached("INSERT INTO t (id, name) VALUES (?1, ?2)", [3, "c"]),
    ).toThrow(/no column named id|has no column/);
    db.exec("DROP TABLE t");
    expect(() => runCached("SELECT * FROM t")).toThrow(/no such table/);
    expect(prepared.length).toBe(2);
  });

  test("a statement is out of the cache while it runs", () => {
    const failing: CacheableSqliteStatement = {
      bind: () => undefined,
      columnCount: 1,
      finalize: () => {
        finalized += 1;
      },
      get: () => undefined,
      getColumnNames: () => undefined,
      parameterCount: 0,
      reset: () => {
        throw new Error("reset failed");
      },
      step: () => false,
    };
    let finalized = 0;
    const local = new SqliteStatementCache(() => failing);
    expect(() => local.run("SELECT 1")).toThrow("reset failed");
    expect([local.size, finalized]).toEqual([0, 1]);
  });
});

describe("co-located sqlite3.wasm backend with cached statements", () => {
  const backend = createSqliteWasmCoLocatedBackend();

  async function withHandle(
    run: (
      exec: (
        sql: string,
        bind?: (string | number | null)[],
      ) => { columnNames: string[]; resultRows: unknown[][] },
    ) => void,
    teardown: "close" | "delete" = "close",
  ): Promise<void> {
    const handle = await backend.open({
      cipher: "chacha20",
      dbName: `stmt-backend-${crypto.randomUUID()}`,
      key: KEY,
      scopeKey: "scope",
    });
    try {
      run((sql, bind) => {
        const columnNames: string[] = [];
        const resultRows: unknown[][] = [];
        handle.exec(sql, {
          ...(bind ? { bind } : {}),
          columnNames,
          resultRows,
          rowMode: "array",
        });
        return { columnNames, resultRows };
      });
    } finally {
      await backend[teardown](handle);
    }
  }

  test("transactions, several statements, and schema changes behave as before", async () => {
    await withHandle((exec) => {
      exec("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)");
      const insert = "INSERT INTO t (id, name) VALUES (?1, ?2)";
      exec(insert, [1, "kept"]);
      exec("SAVEPOINT sp");
      exec(insert, [2, "rolled back"]);
      exec("ROLLBACK TO sp");
      exec("RELEASE sp");
      exec("BEGIN");
      exec(insert, [3, "committed"]);
      exec("COMMIT");
      exec("INSERT INTO t VALUES (4, 'a'); INSERT INTO t VALUES (5, 'b')");
      expect(exec("SELECT * FROM t ORDER BY id")).toEqual({
        columnNames: ["id", "name"],
        resultRows: [
          [1, "kept"],
          [3, "committed"],
          [4, "a"],
          [5, "b"],
        ],
      });
      exec("ALTER TABLE t ADD COLUMN extra TEXT DEFAULT 'x'");
      expect(exec("SELECT * FROM t WHERE id = ?1", [1])).toEqual({
        columnNames: ["id", "name", "extra"],
        resultRows: [[1, "kept", "x"]],
      });
      exec("SAVEPOINT ddl");
      exec("ALTER TABLE t ADD COLUMN undone TEXT");
      expect(exec("SELECT * FROM t WHERE id = ?1", [1]).columnNames).toEqual([
        "id",
        "name",
        "extra",
        "undone",
      ]);
      exec("ROLLBACK TO ddl");
      exec("RELEASE ddl");
      expect(exec("SELECT * FROM t WHERE id = ?1", [1])).toEqual({
        columnNames: ["id", "name", "extra"],
        resultRows: [[1, "kept", "x"]],
      });
      expect(exec("PRAGMA user_version").resultRows).toEqual([[0]]);
      exec("DROP TABLE t");
      expect(() => exec("SELECT * FROM t WHERE id = ?1", [1])).toThrow(
        /no such table/,
      );
    });
  });

  test("cached statements are finalized before schema changes and teardown", async () => {
    const sqlite3 = await loadSqlite3();
    let raw: RawDb | null = null;
    const openStatements = (): number => {
      let count = 0;
      for (
        let statement = sqlite3.capi.sqlite3_next_stmt(raw?.pointer ?? 0, 0);
        statement;
        statement = sqlite3.capi.sqlite3_next_stmt(raw?.pointer ?? 0, statement)
      ) {
        count += 1;
      }
      return count;
    };
    const atTeardown: number[] = [];
    const observed = createSqliteWasmCoLocatedBackend({
      closeDatabase: (db) => {
        atTeardown.push(openStatements());
        return closeDatabase(db);
      },
      deleteDatabase: (db) => {
        atTeardown.push(openStatements());
        return deleteDatabase(db);
      },
      initDatabase: async (options) => {
        raw = await initDatabase(options);
        return raw;
      },
    });
    for (const teardown of ["close", "delete"] as const) {
      const handle = await observed.open({
        cipher: "chacha20",
        dbName: `stmt-observed-${crypto.randomUUID()}`,
        key: KEY,
        scopeKey: "scope",
      });
      const exec = (sql: string) =>
        handle.exec(sql, { resultRows: [], rowMode: "array" });
      exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
      exec("INSERT INTO t (id) VALUES (1)");
      exec("SELECT id FROM t");
      expect(openStatements()).toBe(2);
      exec("SAVEPOINT sp");
      exec("RELEASE sp");
      // A data statement run without row collection goes uncached and, like
      // transaction control, leaves the cache alone.
      handle.exec("INSERT INTO t (id) VALUES (2)");
      expect(openStatements()).toBe(2);
      for (const schemaChanging of [
        "ALTER TABLE t ADD COLUMN extra TEXT",
        "PRAGMA user_version = 1",
        "ROLLBACK",
        "SELECT 1; SELECT 2",
      ]) {
        exec("SELECT id FROM t");
        expect(openStatements()).toBeGreaterThan(0);
        try {
          exec(schemaChanging);
        } catch {
          // ROLLBACK outside a transaction fails after the cache is dropped.
        }
        expect([schemaChanging, openStatements()]).toEqual([schemaChanging, 0]);
      }
      exec("SELECT id FROM t");
      expect(openStatements()).toBe(1);
      // Preparing schema-changing SQL on the handle drops the cache as well.
      const pragma = handle.prepare?.("PRAGMA user_version = 2");
      expect(openStatements()).toBe(1);
      pragma?.finalize();
      exec("SELECT id FROM t");
      await observed[teardown](handle);
    }
    expect(atTeardown).toEqual([0, 0]);
  });
});
