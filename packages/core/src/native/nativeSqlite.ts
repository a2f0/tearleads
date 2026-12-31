import { FFIType, JSCallback, ptr } from "bun:ffi";
import {
  decodeNativeUtf8,
  loadNativeLibrary,
  type NativeLibrary,
  parseNativeErrorEnvelope,
  takeNativeOutputBytes,
} from "../nativeLibrary";

const UTF8_ENCODER = new TextEncoder();
const SQLITE_KEY_BYTES = 32;

export type NativeSqlRowValue = string | number | null;
export type NativeSqlRow = Record<string, NativeSqlRowValue>;
export type NativeSqlArrayRow = NativeSqlRowValue[];
export type NativeSqlBind =
  Record<string, NativeSqlRowValue> | ReadonlyArray<NativeSqlRowValue>;
export type NativeSqlRowMode = "object" | "array";

export interface NativeSqliteExecOptions {
  readonly sql: string;
  readonly bind?: NativeSqlBind;
  readonly rowMode?: NativeSqlRowMode;
}

export interface NativePersistentDatabaseOptions {
  /**
   * Invoked by the native VFS before every file lock, write, truncate,
   * creation, and journal deletion (including during `close()` rollback).
   * Throwing aborts the SQLite I/O with `SQLITE_IOERR` and propagates the
   * thrown error with SQLite's error attached as its `cause`.
   */
  readonly assertWritable?: (() => void) | undefined;
}

export type NativeSqliteErrorKind =
  | "notadb"
  | "eloop"
  | "temp_file"
  | "lock_lost"
  | "busy"
  | "storage_full"
  | "invalid"
  | "sqlite"
  | "panic";

function normalizeErrorKind(kind: string): NativeSqliteErrorKind {
  switch (kind) {
    case "notadb":
    case "eloop":
    case "temp_file":
    case "lock_lost":
    case "busy":
    case "storage_full":
    case "invalid":
    case "sqlite":
    case "panic":
      return kind;
    default:
      return "sqlite";
  }
}

function isSqlRowValue(value: unknown): value is NativeSqlRowValue {
  return (
    value === null || typeof value === "string" || typeof value === "number"
  );
}

function parseArrayRow(entry: unknown): NativeSqlArrayRow {
  if (!Array.isArray(entry)) {
    throw new NativeSqliteError(
      "sqlite",
      "Native SQLite returned a malformed array row.",
    );
  }
  const tuple: NativeSqlArrayRow = [];
  for (const cell of entry) {
    if (!isSqlRowValue(cell)) {
      throw new NativeSqliteError(
        "sqlite",
        "Native SQLite returned an unsupported cell value.",
      );
    }
    tuple.push(cell);
  }
  return tuple;
}

function parseObjectRow(entry: unknown): NativeSqlRow {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    throw new NativeSqliteError(
      "sqlite",
      "Native SQLite returned a malformed object row.",
    );
  }
  const record: NativeSqlRow = {};
  for (const [key, cell] of Object.entries(entry)) {
    if (!isSqlRowValue(cell)) {
      throw new NativeSqliteError(
        "sqlite",
        "Native SQLite returned an unsupported cell value.",
      );
    }
    record[key] = cell;
  }
  return record;
}

function parseSqlRows(
  raw: unknown,
  rowMode: NativeSqlRowMode,
): Array<NativeSqlRow | NativeSqlArrayRow> {
  if (!Array.isArray(raw)) {
    throw new NativeSqliteError(
      "sqlite",
      "Native SQLite returned a non-array row payload.",
    );
  }
  return rowMode === "array" ? raw.map(parseArrayRow) : raw.map(parseObjectRow);
}

export class NativeSqliteError extends Error {
  readonly kind: NativeSqliteErrorKind;
  readonly sqliteMessage: string | undefined;
  readonly code: string | undefined;

  constructor(
    kind: NativeSqliteErrorKind,
    message: string,
    sqliteMessage?: string,
  ) {
    const cause =
      sqliteMessage && sqliteMessage !== message
        ? new Error(sqliteMessage)
        : undefined;
    super(message, cause ? { cause } : undefined);
    this.name = "NativeSqliteError";
    this.kind = kind;
    this.sqliteMessage = sqliteMessage;
    this.code =
      kind === "eloop"
        ? "ELOOP"
        : kind === "storage_full"
          ? "SQLITE_FULL"
          : undefined;
  }
}

export interface NativeSqliteDatabase {
  exec(options: NativeSqliteExecOptions): {
    rows: Array<NativeSqlRow | NativeSqlArrayRow>;
  };
  close(): void;
}

interface GuardHandle {
  readonly addr: bigint;
  clearError(): void;
  close(): void;
  takeError(): unknown;
}

function createGuardHandle(
  assertWritable: (() => void) | undefined,
): GuardHandle | undefined {
  if (!assertWritable) return undefined;
  let capturedError: unknown;
  const callback = new JSCallback(
    () => {
      try {
        assertWritable();
        return 0;
      } catch (error) {
        capturedError ??= error;
        return 1;
      }
    },
    { args: [], returns: FFIType.i32 },
  );
  if (callback.ptr === null) {
    callback.close();
    throw new NativeSqliteError(
      "invalid",
      "Failed to allocate native SQLite write-guard callback.",
    );
  }
  const addr = BigInt(callback.ptr);
  return {
    addr,
    clearError() {
      capturedError = undefined;
    },
    close() {
      capturedError = undefined;
      callback.close();
    },
    takeError() {
      const error = capturedError;
      capturedError = undefined;
      return error;
    },
  };
}

function toNativeError(
  library: NativeLibrary,
  errPtr: bigint,
  errLen: bigint,
  fallbackMessage: string,
  guard: GuardHandle | undefined,
): Error {
  const bytes = takeNativeOutputBytes(library, errPtr, errLen);
  const envelope = parseNativeErrorEnvelope(bytes, fallbackMessage);
  const nativeError = new NativeSqliteError(
    normalizeErrorKind(envelope.kind),
    envelope.message,
    envelope.sqliteMessage,
  );
  const captured = guard?.takeError();
  if (nativeError.kind === "lock_lost" && captured instanceof Error) {
    if (captured.cause === undefined && nativeError.sqliteMessage) {
      captured.cause = new Error(nativeError.sqliteMessage);
    }
    return captured;
  }
  return nativeError;
}

function assertFiniteBindValues(bind: NativeSqlBind | undefined): void {
  if (bind === undefined) return;
  const values = Array.isArray(bind) ? bind : Object.values(bind);
  for (const value of values) {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new NativeSqliteError(
        "invalid",
        "SQL numeric bind values must be finite numbers.",
      );
    }
  }
}

function wrapHandle(
  library: NativeLibrary,
  handle: bigint,
  guard: GuardHandle | undefined,
): NativeSqliteDatabase {
  let closed = false;
  const outPtr = new BigUint64Array(1);
  const outLen = new BigUint64Array(1);

  return {
    exec(options) {
      if (closed) {
        throw new NativeSqliteError("invalid", "SQLite connection is closed.");
      }
      guard?.clearError();
      assertFiniteBindValues(options.bind);
      const rowMode: NativeSqlRowMode = options.rowMode ?? "object";
      const payload = UTF8_ENCODER.encode(
        JSON.stringify({
          sql: options.sql,
          ...(options.bind !== undefined ? { bind: options.bind } : {}),
          rowMode,
        }),
      );
      outPtr[0] = 0n;
      outLen[0] = 0n;
      const rc = library.symbols.tearleads_native_sqlite_exec(
        handle,
        ptr(payload),
        BigInt(payload.byteLength),
        ptr(outPtr),
        ptr(outLen),
      );
      const ptrAddr = outPtr[0] ?? 0n;
      const byteLength = outLen[0] ?? 0n;
      if (rc !== 0) {
        throw toNativeError(
          library,
          ptrAddr,
          byteLength,
          "Native SQLite statement execution failed.",
          guard,
        );
      }
      guard?.clearError();
      const outputBytes = takeNativeOutputBytes(library, ptrAddr, byteLength);
      const parsed: unknown = JSON.parse(decodeNativeUtf8(outputBytes));
      return { rows: parseSqlRows(parsed, rowMode) };
    },
    close() {
      if (closed) return;
      closed = true;
      guard?.clearError();
      try {
        library.symbols.tearleads_native_sqlite_close(handle);
      } finally {
        guard?.close();
      }
    },
  };
}

/** Opens an ephemeral in-memory native SQLite database. */
export function openNativeMemoryDatabase(): NativeSqliteDatabase {
  const library = loadNativeLibrary();
  const outHandle = new BigUint64Array(1);
  const outErrPtr = new BigUint64Array(1);
  const outErrLen = new BigUint64Array(1);
  const rc = library.symbols.tearleads_native_sqlite_open_memory(
    ptr(outHandle),
    ptr(outErrPtr),
    ptr(outErrLen),
  );
  if (rc !== 0) {
    throw toNativeError(
      library,
      outErrPtr[0] ?? 0n,
      outErrLen[0] ?? 0n,
      "Failed to open native in-memory SQLite database.",
      undefined,
    );
  }
  return wrapHandle(library, outHandle[0] ?? 0n, undefined);
}

/**
 * Opens a persistent ChaCha20-encrypted native `SQLite3MultipleCiphers`
 * database at `databaseFile`, enforcing `0600` creation mode, atomic
 * `O_NOFOLLOW` symlink refusal, temporary-file refusal, and optional VFS
 * write-guard checks on every lock, write, truncate, create, and delete.
 */
export function openNativePersistentDatabase(
  databaseFile: string,
  key: Uint8Array,
  options?: NativePersistentDatabaseOptions,
): NativeSqliteDatabase {
  if (key.byteLength !== SQLITE_KEY_BYTES) {
    throw new NativeSqliteError(
      "invalid",
      `A store key is ${SQLITE_KEY_BYTES} bytes.`,
    );
  }
  const library = loadNativeLibrary();
  const pathBytes = UTF8_ENCODER.encode(databaseFile);
  if (pathBytes.byteLength === 0) {
    throw new NativeSqliteError("invalid", "Database path must not be empty.");
  }
  const guard = createGuardHandle(options?.assertWritable);
  // Copy key into a dedicated tightly-sized buffer so subarray views and zeroing
  // never touch caller memory.
  const keyCopy = new Uint8Array(SQLITE_KEY_BYTES);
  keyCopy.set(key);
  const outHandle = new BigUint64Array(1);
  const outErrPtr = new BigUint64Array(1);
  const outErrLen = new BigUint64Array(1);
  let opened = false;
  try {
    const rc = library.symbols.tearleads_native_sqlite_open_persistent(
      ptr(pathBytes),
      BigInt(pathBytes.byteLength),
      ptr(keyCopy),
      BigInt(keyCopy.byteLength),
      guard?.addr ?? 0n,
      ptr(outHandle),
      ptr(outErrPtr),
      ptr(outErrLen),
    );
    if (rc !== 0) {
      throw toNativeError(
        library,
        outErrPtr[0] ?? 0n,
        outErrLen[0] ?? 0n,
        `Failed to open native SQLite database at ${databaseFile}.`,
        guard,
      );
    }
    opened = true;
    return wrapHandle(library, outHandle[0] ?? 0n, guard);
  } finally {
    keyCopy.fill(0);
    if (!opened) {
      guard?.close();
    }
  }
}
