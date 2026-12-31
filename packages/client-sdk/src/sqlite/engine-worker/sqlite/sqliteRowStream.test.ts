import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { EngineWasmSqlResultSink } from "@tearleads/core/engine-wasm";
import { loadSqlite3 } from "@tearleads/sqlite-worker/load-sqlite3";
import type { CoLocatedSqliteDatabase } from "../protocol";
import { createSqliteWasmCoLocatedBackend } from "./coLocatedSqliteWasmBackend";
import { sqliteRowMemoryOf } from "./sqliteRowStream";

type Bind = (string | number | bigint | Uint8Array | null)[];

interface Streamed {
  readonly columnNames: string[];
  readonly resultRows: unknown[][];
  /** How each text reached the sink: copied from the heap, or decoded. */
  readonly texts: ("copied" | "decoded")[];
}

const DECODER = new TextDecoder("utf-8", { fatal: true });

/** A sink that keeps what it is given, as `exec` would have returned it. */
function recordingSink(): { sink: EngineWasmSqlResultSink; out: Streamed } {
  const out: Streamed = { columnNames: [], resultRows: [], texts: [] };
  let columns = -1;
  let row: unknown[] = [];
  const text = (value: string): void => {
    if (out.columnNames.length < columns) {
      out.columnNames.push(value);
    } else {
      row.push(value);
    }
  };
  const sink: EngineWasmSqlResultSink = {
    asciiText(memory, offset, length) {
      const bytes = memory.subarray(offset, offset + length);
      if (length > 256 || bytes.some((byte) => byte > 0x7f)) {
        return false;
      }
      out.texts.push("copied");
      text(DECODER.decode(bytes));
      return true;
    },
    blob(memory, offset, length) {
      row.push(memory.slice(offset, offset + length));
    },
    endRow() {
      expect(row.length).toBe(columns);
      out.resultRows.push(row);
      row = [];
    },
    integer(value) {
      row.push(value);
    },
    null() {
      row.push(null);
    },
    real(value) {
      row.push(value);
    },
    start(columnCount) {
      expect(columns).toBe(-1);
      columns = columnCount;
    },
    text(value) {
      out.texts.push("decoded");
      text(value);
    },
  };
  return { out, sink };
}

/** `exec` rows with every integer as a `bigint`, as the sink receives them. */
function asStreamed(rows: unknown[][], integers: boolean[]): unknown[][] {
  return rows.map((row) =>
    row.map((cell, index) =>
      typeof cell === "number" && integers[index] === true
        ? BigInt(cell)
        : cell,
    ),
  );
}

const KEY = "c".repeat(64);
const backend = createSqliteWasmCoLocatedBackend();
let handle: CoLocatedSqliteDatabase;

function collect(sql: string, bind?: Bind) {
  const columnNames: string[] = [];
  const resultRows: unknown[][] = [];
  handle.exec(sql, {
    ...(bind ? { bind } : {}),
    columnNames,
    resultRows,
    rowMode: "array",
  });
  return { columnNames, resultRows };
}

function stream(sql: string, bind: Bind = []): Streamed | null {
  const { out, sink } = recordingSink();
  if (handle.execInto === undefined) {
    throw new Error("the sqlite3.wasm backend does not stream rows");
  }
  return handle.execInto(sql, bind, sink) ? out : null;
}

beforeAll(async () => {
  handle = await backend.open({
    cipher: "chacha20",
    dbName: `row-stream-${crypto.randomUUID()}`,
    key: KEY,
    scopeKey: "scope",
  });
  handle.exec(
    "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, score REAL, raw BLOB)",
  );
});

afterAll(async () => {
  await backend.close(handle);
});

describe("rows streamed from sqlite3.wasm", () => {
  test("this build of sqlite3.wasm can be read in place", async () => {
    expect(sqliteRowMemoryOf(await loadSqlite3())).not.toBeNull();
    for (const partial of [
      null,
      {},
      { wasm: {} },
      { wasm: { bigIntEnabled: true, exports: {}, heap8u: () => null } },
    ]) {
      expect(sqliteRowMemoryOf(partial)).toBeNull();
    }
  });

  test("are the rows exec collects, cell for cell", () => {
    const long = "x".repeat(300);
    const cases: [string, Bind, boolean[]][] = [
      ["SELECT 1 AS n WHERE 0", [], [true]],
      [
        "SELECT 7 AS n, -9007199254740993 AS big, 1.5 AS real, 2.0 AS whole, NULL AS missing",
        [],
        [true, true, false, false, false],
      ],
      [
        "SELECT 'plain' AS a, '' AS empty, 'caf\u00e9' AS accented, ?1 AS long, 'a' || char(0) || 'b' AS nul",
        [long],
        [],
      ],
      [
        "SELECT CAST(x'ff61fe' AS TEXT) AS not_utf8, x'00ff' AS raw, x'' AS none",
        [],
        [],
      ],
      ['SELECT 1 AS "na\u00efve name", 2 AS plain', [], [true, true]],
      [
        "INSERT INTO t (id, name, score, raw) VALUES (?1, ?2, ?3, ?4)",
        [1, "first", 0.5, new Uint8Array([1, 2, 3])],
        [],
      ],
      [
        "INSERT INTO t (id, name, score, raw) VALUES (?1, ?2, ?3, ?4) RETURNING id, name, score, raw",
        [2, "\u65e5\u672c\u8a9e", 3, null],
        [true, false, false, false],
      ],
      ["SELECT id, name, score, raw FROM t ORDER BY id", [], [true]],
      [
        "UPDATE t SET name = name || ?1 WHERE id >= ?2 RETURNING id, name",
        ["!", 1],
        [true],
      ],
      ["DELETE FROM t WHERE id = ?1", [99], []],
      [
        "WITH c(n) AS (VALUES (1), (2), (3)) SELECT n, n * 1.5 AS f FROM c",
        [],
        [true],
      ],
    ];
    for (const [sql, bind, integers] of cases) {
      // Both paths run on the same rows: what the streamed one wrote is
      // undone before the collected one runs.
      handle.exec("SAVEPOINT streamed");
      const streamed = stream(sql, [...bind]);
      handle.exec("ROLLBACK TO streamed");
      handle.exec("RELEASE streamed");
      const collected = collect(sql, [...bind]);
      expect([sql, streamed?.columnNames]).toEqual([
        sql,
        collected.columnNames,
      ]);
      expect([sql, streamed?.resultRows]).toEqual([
        sql,
        asStreamed(collected.resultRows, integers),
      ]);
    }
  });

  test("copies short ASCII text from the heap and decodes the rest", () => {
    const texts = (sql: string, bind: Bind = []) => stream(sql, bind)?.texts;
    // The first entry of each is the column name.
    expect(texts("SELECT 'doc-bench-007' AS a")).toEqual(["copied", "copied"]);
    expect(texts("SELECT 'caf\u00e9' AS a")).toEqual(["copied", "decoded"]);
    expect(texts("SELECT ?1 AS a", ["x".repeat(256)])).toEqual([
      "copied",
      "copied",
    ]);
    expect(texts("SELECT ?1 AS a", ["x".repeat(257)])).toEqual([
      "copied",
      "decoded",
    ]);
    expect(texts('SELECT 1 AS "\u00e9"')).toEqual(["decoded"]);
  });

  test("leaves transactions, schema changes, and several statements to exec", () => {
    for (const sql of [
      "BEGIN",
      "COMMIT",
      "SAVEPOINT s",
      "PRAGMA user_version",
      "CREATE TABLE u (a)",
      "SELECT 1; SELECT 2",
    ]) {
      expect([sql, stream(sql)]).toEqual([sql, null]);
    }
  });

  test("a statement that fails is not kept, and the next run is clean", () => {
    stream("INSERT INTO t (id, name) VALUES (?1, ?2)", [50, "kept"]);
    expect(() =>
      stream("INSERT INTO t (id, name) VALUES (?1, ?2)", [50, "clash"]),
    ).toThrow(/constraint/i);
    expect(
      stream("INSERT INTO t (id, name) VALUES (?1, ?2)", [51, "after"]),
    ).toEqual({ columnNames: [], resultRows: [], texts: [] });
    expect(stream("SELECT name FROM t WHERE id >= 50 ORDER BY id")).toEqual({
      columnNames: ["name"],
      resultRows: [["kept"], ["after"]],
      texts: ["copied", "copied", "copied"],
    });
    // Unbound parameters are NULL: a cached statement run again without
    // bindings does not see the ones it ran with.
    const bound = "SELECT name FROM t WHERE id >= ?1";
    expect(stream(bound, [50])?.resultRows).toEqual([["kept"], ["after"]]);
    expect(stream(bound)?.resultRows).toEqual([]);
  });
});
