import { type FrameWriter, SQL_STATUS, SQL_TAG } from "./engineWasmFrame";

/**
 * Receives one statement's result while SQLite steps it, so that a row never
 * becomes a JavaScript array of strings on its way into the response frame.
 *
 * Call `start` once, then one `text` or `asciiText` per column name, then for
 * every row one call per cell followed by `endRow`. `memory` is the SQLite
 * heap: a view of it is only read during the call.
 */
export interface EngineWasmSqlResultSink {
  /** Starts the result with the number of columns of every row. */
  start(columnCount: number): void;
  /** One column name, or one TEXT cell. */
  text(value: string): void;
  /**
   * One column name or TEXT cell whose UTF-8 is `length` bytes of `memory` at
   * `offset`. Returns `false`, having taken nothing, unless those bytes are
   * few and all ASCII; the caller then decodes them and calls `text`.
   */
  asciiText(memory: Uint8Array, offset: number, length: number): boolean;
  /** One NULL cell. */
  null(): void;
  /** One INTEGER cell. */
  integer(value: bigint): void;
  /** One REAL cell. A whole number is stored as an integer. */
  real(value: number): void;
  /** One BLOB cell: `length` bytes of `memory` at `offset`. */
  blob(memory: Uint8Array, offset: number, length: number): void;
  /** Ends a row after its last cell. */
  endRow(): void;
}

/** Appends one JavaScript number as the cell `oo1.DB.exec()` would yield. */
export function writeNumberCell(writer: FrameWriter, raw: number): void {
  if (!Number.isFinite(raw)) {
    throw new Error(
      `Non-finite SQLite number in engine-wasm bridge: ${String(raw)}`,
    );
  }
  // `oo1.DB.exec()` surfaces both SQLite INTEGER and whole-number REAL cells
  // as JS `number`; normalizing safe integers to the integer tag matches
  // Tearleads' 76-table schema (which has zero REAL/FLOAT/NUMERIC columns)
  // and `.tbu` JSON semantics. Ad-hoc floating-point expressions (e.g.
  // AVG/julianday) returning whole numbers also normalize to integers and
  // are unsupported here.
  if (Number.isInteger(raw)) {
    if (!Number.isSafeInteger(raw)) {
      throw new Error(
        `Unsafe integer number in engine-wasm bridge (${String(raw)}); enable BigInt mode on the SQLite adapter`,
      );
    }
    writer.u8(SQL_TAG.integer);
    writer.i64(BigInt(raw));
  } else {
    writer.u8(SQL_TAG.real);
    writer.f64(raw);
  }
}

/**
 * Writes a statement's result into a `host_sql_exec` response frame as it
 * arrives: the same bytes `oo1.DB.exec()` rows encode to. The counts that are
 * only known at the end are filled in by {@link finish}.
 */
export class SqlResultFrameSink implements EngineWasmSqlResultSink {
  private rowsAffectedAt = -1;
  private rowCountAt = -1;
  private columnCount = 0;
  private namesLeft = 0;
  private cellsInRow = 0;
  private rows = 0;

  constructor(private readonly writer: FrameWriter) {}

  /** Whether `start` was called, so the frame holds part of a result. */
  get started(): boolean {
    return this.rowsAffectedAt >= 0;
  }

  start(columnCount: number): void {
    if (this.started) {
      throw new Error("host SQL result started twice");
    }
    this.writer.u8(SQL_STATUS.ok);
    this.rowsAffectedAt = this.writer.reserveU64();
    this.writer.u32(columnCount);
    this.columnCount = columnCount;
    this.namesLeft = columnCount;
    if (columnCount === 0) {
      this.rowCountAt = this.writer.reserveU32();
    }
  }

  private named(): void {
    this.namesLeft -= 1;
    if (this.namesLeft === 0) {
      this.rowCountAt = this.writer.reserveU32();
    }
  }

  /** Counts one cell, which must follow `start` and every column name. */
  private cell(): void {
    if (this.rowCountAt < 0) {
      throw new Error("host SQL cell precedes its column names");
    }
    this.cellsInRow += 1;
  }

  text(value: string): void {
    if (this.namesLeft > 0) {
      this.writer.text(value);
      this.named();
      return;
    }
    this.cell();
    this.writer.u8(SQL_TAG.text);
    this.writer.text(value);
  }

  asciiText(memory: Uint8Array, offset: number, length: number): boolean {
    const name = this.namesLeft > 0;
    if (!this.writer.asciiText(!name, memory, offset, length)) {
      return false;
    }
    if (name) {
      this.named();
    } else {
      this.cell();
    }
    return true;
  }

  null(): void {
    this.cell();
    this.writer.u8(SQL_TAG.null);
  }

  integer(value: bigint): void {
    this.cell();
    this.writer.u8(SQL_TAG.integer);
    this.writer.i64(value);
  }

  real(value: number): void {
    this.cell();
    writeNumberCell(this.writer, value);
  }

  blob(memory: Uint8Array, offset: number, length: number): void {
    this.cell();
    if (offset < 0 || length < 0 || offset + length > memory.byteLength) {
      throw new Error("host SQL blob lies outside the SQLite heap");
    }
    this.writer.u8(SQL_TAG.blob);
    this.writer.bytes(memory.subarray(offset, offset + length));
  }

  endRow(): void {
    if (this.cellsInRow !== this.columnCount) {
      throw new Error(
        `host SQL row width ${this.cellsInRow} disagrees with ${this.columnCount} columns`,
      );
    }
    this.cellsInRow = 0;
    this.rows += 1;
  }

  /** Completes the frame once the statement has run. */
  finish(rowsAffected: number): void {
    if (this.rowCountAt < 0 || this.cellsInRow !== 0) {
      throw new Error("host SQL result is incomplete");
    }
    this.writer.setU64(
      this.rowsAffectedAt,
      BigInt(Number.isSafeInteger(rowsAffected) ? rowsAffected : 0),
    );
    this.writer.setU32(this.rowCountAt, this.rows);
  }
}
