import {
  BLOB_OP,
  BLOB_STATUS,
  FrameReader,
  FrameWriter,
  SQL_STATUS,
  SQL_TAG,
} from "./engineWasmFrame";
import {
  type EngineWasmSqlResultSink,
  SqlResultFrameSink,
  writeNumberCell,
} from "./engineWasmSqlResult";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Minimal synchronous SQLite database handle compatible with `sqlite3.wasm`
 * `oo1.DB`. Adapters serving 64-bit SQLite integers beyond
 * `Number.MAX_SAFE_INTEGER` must return them as `bigint` (e.g. `sqlite3.wasm`
 * BigInt support or `bun:sqlite` `{ safeIntegers: true }`).
 *
 * A `Uint8Array` passed in `bind` is only valid during that `exec` call: it
 * aliases the request frame, which is wiped when the call returns, so an
 * adapter that keeps a binding must copy it.
 */
export type EngineWasmBindScalar = string | number | bigint | Uint8Array | null;

export interface EngineWasmSqliteDatabase {
  exec(
    sql: string,
    options?: {
      bind?: ReadonlyArray<EngineWasmBindScalar>;
      columnNames?: string[];
      rowMode?: "array";
      resultRows?: unknown[][];
    },
  ): unknown;
  changes(total?: boolean): number;
  /**
   * Optional: runs `sql` once and hands its result to `sink` as SQLite steps
   * it, instead of collecting rows for {@link exec}. Returns `false`, having
   * run nothing and left `sink` alone, for SQL it only runs through `exec`.
   */
  execInto?(
    sql: string,
    bind: ReadonlyArray<EngineWasmBindScalar>,
    sink: EngineWasmSqlResultSink,
  ): boolean;
}

/**
 * Synchronous in-worker blob store seam (OPFS `FileSystemSyncAccessHandle` or
 * memory). Passes raw/ciphertext bytes straight through without adding its own
 * encryption layer; at-rest encryption is owned by the caller or backing store
 * (e.g., encrypted `.tbu` archives or AEAD-framed blob payloads).
 */
export interface EngineWasmBlobStore {
  readBlob(storageKey: string): Uint8Array | null;
  writeBlob(storageKey: string, bytes: Uint8Array): void;
  deleteBlob(storageKey: string): void;
}

const MIN_SAFE_INTEGER = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_INTEGER = BigInt(Number.MAX_SAFE_INTEGER);

const UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

export function decodeUtf8(bytes: Uint8Array): string {
  return UTF8_DECODER.decode(bytes);
}

export function encodeBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(i + step, bytes.length));
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(""));
}

export function decodeBase64(base64: string): Uint8Array {
  const bin = atob(base64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function readBinding(reader: FrameReader): EngineWasmBindScalar {
  const tag = reader.u8();
  switch (tag) {
    case SQL_TAG.null:
      return null;
    case SQL_TAG.integer: {
      const parsed = reader.i64();
      return parsed >= MIN_SAFE_INTEGER && parsed <= MAX_SAFE_INTEGER
        ? Number(parsed)
        : parsed;
    }
    case SQL_TAG.real:
      return reader.f64();
    case SQL_TAG.text:
      return reader.text();
    case SQL_TAG.blob:
      return reader.bytes();
    default:
      throw new Error(`unknown SQL value tag ${tag}`);
  }
}

function decodeSqlRequest(requestBytes: Uint8Array): {
  readonly bindings: EngineWasmBindScalar[];
  readonly sql: string;
} {
  try {
    const reader = new FrameReader(requestBytes);
    const sql = reader.text();
    const count = reader.u32();
    // Every binding carries at least its 1-byte tag.
    if (count > reader.remaining) {
      throw new Error("frame binding count exceeds frame size");
    }
    const bindings: EngineWasmBindScalar[] = [];
    for (let i = 0; i < count; i += 1) {
      bindings.push(readBinding(reader));
    }
    reader.finish();
    return { bindings, sql };
  } catch (error: unknown) {
    throw new Error(
      `malformed host SQL request frame: ${describeError(error)}`,
    );
  }
}

function writeCell(writer: FrameWriter, raw: unknown): void {
  if (raw === null || raw === undefined) {
    writer.u8(SQL_TAG.null);
  } else if (typeof raw === "bigint") {
    writer.u8(SQL_TAG.integer);
    writer.i64(raw);
  } else if (typeof raw === "number") {
    writeNumberCell(writer, raw);
  } else if (typeof raw === "string") {
    writer.u8(SQL_TAG.text);
    writer.text(raw);
  } else if (ArrayBuffer.isView(raw)) {
    writer.u8(SQL_TAG.blob);
    writer.bytes(
      raw instanceof Uint8Array
        ? raw
        : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
    );
  } else {
    throw new Error(
      `Unsupported SQLite result cell type in engine-wasm bridge: ${typeof raw}`,
    );
  }
}

function describeError(error: unknown): string {
  return error instanceof Error && error.message.length > 0
    ? error.message
    : String(error);
}

const STORAGE_FULL_MESSAGE_NEEDLES = [
  "sqlite_full",
  "database or disk is full",
  "quotaexceedederror",
  "quota exceeded",
  "no space left",
  "enospc",
  "edquot",
] as const;

const STORAGE_FULL_NAMES = new Set([
  "QuotaExceededError",
  "NS_ERROR_DOM_QUOTA_REACHED",
]);

const STORAGE_FULL_CODES = new Set<unknown>([
  "SQLITE_FULL",
  "ENOSPC",
  "EDQUOT",
]);

function isStorageFullRecord(record: Record<string, unknown>): boolean {
  const rawName: unknown = Reflect.get(record, "name");
  const name = typeof rawName === "string" ? rawName : "";
  if (STORAGE_FULL_NAMES.has(name)) {
    return true;
  }
  const code: unknown = Reflect.get(record, "code");
  if (
    STORAGE_FULL_CODES.has(code) ||
    Reflect.get(record, "resultCode") === 13 ||
    (Reflect.get(record, "errno") === 13 &&
      name === "SQLiteError" &&
      code !== "EACCES")
  ) {
    return true;
  }
  return code === 22 && (name === "DOMException" || name === "");
}

function isStorageFullSingle(value: unknown): boolean {
  if (isRecord(value) && isStorageFullRecord(value)) {
    return true;
  }
  const lower = describeError(value).toLowerCase();
  return STORAGE_FULL_MESSAGE_NEEDLES.some((needle) => lower.includes(needle));
}

/**
 * Classifies whether a thrown host SQLite, OPFS, or filesystem error indicates
 * exhausted local disk space or browser storage quota (`SQLITE_FULL`,
 * `QuotaExceededError`, `NS_ERROR_DOM_QUOTA_REACHED`, `ENOSPC`, or `EDQUOT`).
 */
export function isStorageFullError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current != null; depth += 1) {
    if (isStorageFullSingle(current)) {
      return true;
    }
    current = isRecord(current) ? Reflect.get(current, "cause") : undefined;
  }
  return false;
}

function classifySqlError(error: unknown): {
  readonly status: number;
  readonly message: string;
} {
  const message = describeError(error);
  if (isStorageFullError(error)) {
    return { message, status: SQL_STATUS.storageFull };
  }
  const lower = message.toLowerCase();
  const isBusy =
    lower.includes("sqlite_busy") ||
    lower.includes("database is locked") ||
    lower.includes("sqlite_locked");
  return { message, status: isBusy ? SQL_STATUS.busy : SQL_STATUS.io };
}

function errorFrame(status: number, message: string): Uint8Array {
  return FrameWriter.build(6 + message.length * 3, (writer) => {
    writer.u8(status);
    writer.text(message);
  });
}

function writeSqlResult(
  writer: FrameWriter,
  columnNames: ReadonlyArray<string>,
  resultRows: ReadonlyArray<ReadonlyArray<unknown>>,
  rowsAffected: number,
): void {
  writer.u8(SQL_STATUS.ok);
  writer.u64(BigInt(Number.isSafeInteger(rowsAffected) ? rowsAffected : 0));
  writer.u32(columnNames.length);
  for (const name of columnNames) {
    writer.text(name);
  }
  if (columnNames.length === 0 && resultRows.length > 0) {
    throw new Error("host SQL rows have no columns");
  }
  writer.u32(resultRows.length);
  for (const row of resultRows) {
    if (row.length !== columnNames.length) {
      throw new Error(
        `host SQL row width ${row.length} disagrees with ${columnNames.length} columns`,
      );
    }
    for (const cell of row) {
      writeCell(writer, cell);
    }
  }
}

/**
 * Runs `sql` through `db.execInto`, when `db` has it and takes this SQL, and
 * returns the response frame its rows were written into as they were stepped.
 */
function executeIntoSqlFrame(
  db: EngineWasmSqliteDatabase,
  sql: string,
  bindings: ReadonlyArray<EngineWasmBindScalar>,
): Uint8Array | null {
  if (db.execInto === undefined) {
    return null;
  }
  let taken = false;
  const frame = FrameWriter.build(1024, (writer) => {
    const sink = new SqlResultFrameSink(writer);
    const before = db.changes(true);
    taken = db.execInto?.(sql, bindings, sink) === true;
    if (taken) {
      sink.finish(Math.max(0, db.changes(true) - before));
    } else if (sink.started) {
      throw new Error("host SQL adapter declined a statement it had begun");
    }
  });
  return taken ? frame : null;
}

/**
 * Executes one Rust `host_sql_exec` request frame synchronously on `db` and
 * returns the response frame. Blob bindings alias `requestBytes`, which the
 * caller wipes once the frame is delivered.
 */
export function executeHostSqlFrame(
  db: EngineWasmSqliteDatabase,
  requestBytes: Uint8Array,
): Uint8Array {
  let decoded: {
    readonly bindings: EngineWasmBindScalar[];
    readonly sql: string;
  };
  try {
    decoded = decodeSqlRequest(requestBytes);
  } catch (error: unknown) {
    return errorFrame(SQL_STATUS.io, describeError(error));
  }
  try {
    const { bindings, sql } = decoded;
    const streamed = executeIntoSqlFrame(db, sql, bindings);
    if (streamed !== null) {
      return streamed;
    }
    const columnNames: string[] = [];
    const resultRows: unknown[][] = [];
    const beforeTotal =
      typeof db.changes === "function" ? db.changes(true) : null;
    db.exec(sql, {
      ...(bindings.length > 0 ? { bind: bindings } : {}),
      columnNames,
      resultRows,
      rowMode: "array",
    });
    const afterTotal =
      typeof db.changes === "function" ? db.changes(true) : null;
    const rowsAffected =
      beforeTotal !== null && afterTotal !== null
        ? Math.max(0, afterTotal - beforeTotal)
        : 0;
    return FrameWriter.build(
      64 + resultRows.length * columnNames.length * 16,
      (writer) => writeSqlResult(writer, columnNames, resultRows, rowsAffected),
    );
  } catch (error: unknown) {
    const classified = classifySqlError(error);
    return errorFrame(classified.status, classified.message);
  }
}

function decodeBlobRequest(requestBytes: Uint8Array): {
  readonly data: Uint8Array | null;
  readonly key: string;
  readonly op: number;
} {
  try {
    const reader = new FrameReader(requestBytes);
    const op = reader.u8();
    if (op !== BLOB_OP.read && op !== BLOB_OP.write && op !== BLOB_OP.delete) {
      throw new Error(`unknown blob op ${op}`);
    }
    const key = reader.text();
    const data = op === BLOB_OP.write ? reader.bytes() : null;
    reader.finish();
    return { data, key, op };
  } catch (error: unknown) {
    throw new Error(
      `malformed host blob request frame: ${describeError(error)}`,
    );
  }
}

function runBlobRequest(
  blobs: EngineWasmBlobStore,
  decoded: {
    readonly data: Uint8Array | null;
    readonly key: string;
    readonly op: number;
  },
): Uint8Array {
  const { data, key, op } = decoded;
  if (op === BLOB_OP.read) {
    const bytes = blobs.readBlob(key);
    if (bytes === null) {
      return statusFrame(BLOB_STATUS.notFound);
    }
    return FrameWriter.build(6 + bytes.byteLength, (writer) => {
      writer.u8(BLOB_STATUS.data);
      writer.bytes(bytes);
    });
  }
  if (data !== null) {
    // The store keeps what it is given, and the request frame is wiped.
    blobs.writeBlob(key, data.slice());
  } else {
    blobs.deleteBlob(key);
  }
  return statusFrame(BLOB_STATUS.ok);
}

function statusFrame(status: number): Uint8Array {
  return FrameWriter.build(2, (writer) => writer.u8(status));
}

/**
 * Executes one Rust `host_blob_op` request frame synchronously on `blobs`
 * and returns the response frame.
 */
export function executeHostBlobFrame(
  blobs: EngineWasmBlobStore,
  requestBytes: Uint8Array,
): Uint8Array {
  let decoded: {
    readonly data: Uint8Array | null;
    readonly key: string;
    readonly op: number;
  };
  try {
    decoded = decodeBlobRequest(requestBytes);
  } catch (error: unknown) {
    return errorFrame(BLOB_STATUS.error, describeError(error));
  }
  try {
    return runBlobRequest(blobs, decoded);
  } catch (error: unknown) {
    const status = isStorageFullError(error)
      ? BLOB_STATUS.storageFull
      : BLOB_STATUS.error;
    return errorFrame(status, describeError(error));
  }
}

/**
 * Runs one host import over a private copy of its request frame, then wipes
 * the request and the response on every path: both can carry bindings, row
 * data, storage keys, or blob plaintext.
 */
export function runWipedHostFrameOp(
  request: Uint8Array,
  execute: (request: Uint8Array) => Uint8Array,
  deliver: (response: Uint8Array) => number,
): number {
  let response: Uint8Array | null = null;
  try {
    response = execute(request);
    return deliver(response);
  } finally {
    request.fill(0);
    response?.fill(0);
  }
}
