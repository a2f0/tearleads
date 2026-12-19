import type { EngineWasmSqlResultSink } from "@tearleads/core/engine-wasm";

type SqliteBindScalar = string | number | bigint | Uint8Array | null;

/** The `sqlite3.wasm` exports that read a stepped statement by its pointer. */
interface SqliteColumnExports {
  sqlite3_column_count(statement: number): number;
  sqlite3_column_name(statement: number, index: number): number;
  sqlite3_column_type(statement: number, index: number): number;
  sqlite3_column_int64(statement: number, index: number): bigint;
  sqlite3_column_double(statement: number, index: number): number;
  sqlite3_column_text(statement: number, index: number): number;
  sqlite3_column_blob(statement: number, index: number): number;
  sqlite3_column_bytes(statement: number, index: number): number;
}

/** The part of `sqlite3.wasm` that reads a row in place: `sqlite3.wasm`. */
export interface SqliteRowMemory {
  /** The current view of the SQLite heap; a view dies when the heap grows. */
  heap8u(): Uint8Array;
  readonly exports: SqliteColumnExports;
}

/** The part of a `sqlite3.wasm` `oo1.Stmt` that {@link stepRowsInto} drives. */
export interface StreamableSqliteStatement {
  readonly pointer?: unknown;
  readonly parameterCount: number;
  bind(values: SqliteBindScalar[]): unknown;
  step(): boolean;
  get(index: number): unknown;
  getColumnName(index: number): unknown;
}

const COLUMN_NAMES: ReadonlyArray<keyof SqliteColumnExports> = [
  "sqlite3_column_count",
  "sqlite3_column_name",
  "sqlite3_column_type",
  "sqlite3_column_int64",
  "sqlite3_column_double",
  "sqlite3_column_text",
  "sqlite3_column_blob",
  "sqlite3_column_bytes",
];

function isRowMemory(wasm: unknown): wasm is SqliteRowMemory {
  if (typeof wasm !== "object" || wasm === null) {
    return false;
  }
  const exports: unknown = Reflect.get(wasm, "exports");
  return (
    typeof Reflect.get(wasm, "heap8u") === "function" &&
    // Without BigInt the 64-bit integer export cannot be called from here.
    Reflect.get(wasm, "bigIntEnabled") === true &&
    typeof exports === "object" &&
    exports !== null &&
    COLUMN_NAMES.every(
      (name) => typeof Reflect.get(exports, name) === "function",
    )
  );
}

/**
 * The row-reading part of a loaded `sqlite3` module, or `null` when this
 * build of it cannot be read in place and rows go through `oo1` instead.
 */
export function sqliteRowMemoryOf(sqlite3: unknown): SqliteRowMemory | null {
  const wasm: unknown =
    typeof sqlite3 === "object" && sqlite3 !== null
      ? Reflect.get(sqlite3, "wasm")
      : null;
  return isRowMemory(wasm) ? wasm : null;
}

const SQLITE_INTEGER = 1;
const SQLITE_FLOAT = 2;
const SQLITE_TEXT = 3;
const SQLITE_BLOB = 4;
const SQLITE_NULL = 5;

function asText(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("SQLite returned a text column that is not a string");
  }
  return value;
}

/**
 * A `sqlite3.wasm` pointer as an offset into the heap. The exports return it
 * as a signed 32-bit integer, negative above 2 GiB.
 */
function heapOffset(pointer: number): number {
  return pointer >>> 0;
}

function writeColumnName(
  statement: StreamableSqliteStatement,
  pointer: number,
  index: number,
  sink: EngineWasmSqlResultSink,
  memory: SqliteRowMemory,
): void {
  const at = heapOffset(memory.exports.sqlite3_column_name(pointer, index));
  if (at !== 0) {
    const heap = memory.heap8u();
    let end = at;
    while (end < heap.byteLength && heap[end] !== 0) {
      end += 1;
    }
    if (sink.asciiText(heap, at, end - at)) {
      return;
    }
  }
  sink.text(asText(statement.getColumnName(index)));
}

function writeCell(
  statement: StreamableSqliteStatement,
  pointer: number,
  index: number,
  sink: EngineWasmSqlResultSink,
  memory: SqliteRowMemory,
): void {
  const api = memory.exports;
  switch (api.sqlite3_column_type(pointer, index)) {
    case SQLITE_NULL:
      sink.null();
      return;
    case SQLITE_INTEGER:
      sink.integer(api.sqlite3_column_int64(pointer, index));
      return;
    case SQLITE_FLOAT:
      sink.real(api.sqlite3_column_double(pointer, index));
      return;
    case SQLITE_TEXT: {
      // The pointer first: SQLite sizes the text when it is asked for it.
      const at = heapOffset(api.sqlite3_column_text(pointer, index));
      const length = api.sqlite3_column_bytes(pointer, index);
      // No pointer for text that has bytes is SQLite out of memory: `oo1`
      // reports it.
      if (
        (at === 0 && length !== 0) ||
        !sink.asciiText(memory.heap8u(), at, length)
      ) {
        sink.text(asText(statement.get(index)));
      }
      return;
    }
    case SQLITE_BLOB: {
      const at = heapOffset(api.sqlite3_column_blob(pointer, index));
      const length = api.sqlite3_column_bytes(pointer, index);
      if (at === 0 && length !== 0) {
        throw new Error("SQLite returned no memory for a blob column");
      }
      sink.blob(memory.heap8u(), at, length);
      return;
    }
    default:
      throw new Error("SQLite returned a column of an unknown type");
  }
}

/**
 * Runs `statement` once and hands its column names and rows to `sink`, the
 * same result `oo1.DB.exec` collects with `rowMode: "array"`. A cell is read
 * where SQLite holds it: short ASCII text and blobs are copied from the heap,
 * and only other text is decoded into a string.
 */
export function stepRowsInto(
  statement: StreamableSqliteStatement,
  bind: ReadonlyArray<SqliteBindScalar>,
  sink: EngineWasmSqlResultSink,
  memory: SqliteRowMemory,
): void {
  const pointer = statement.pointer;
  if (typeof pointer !== "number") {
    throw new Error("SQLite statement has no pointer");
  }
  if (bind.length > 0 && statement.parameterCount > 0) {
    statement.bind([...bind]);
  }
  let more = statement.step();
  // Counted after stepping: a statement recompiled for a changed schema
  // reports its new columns only once it has run.
  const columns = memory.exports.sqlite3_column_count(pointer);
  sink.start(columns);
  for (let index = 0; index < columns; index += 1) {
    writeColumnName(statement, pointer, index, sink, memory);
  }
  while (more) {
    for (let index = 0; index < columns; index += 1) {
      writeCell(statement, pointer, index, sink, memory);
    }
    sink.endRow();
    more = statement.step();
  }
}
