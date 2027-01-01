import { ptr } from "bun:ffi";
import {
  decodeNativeUtf8,
  loadNativeLibrary,
  type NativeLibrary,
  parseNativeErrorEnvelope,
} from "../nativeLibrary";
import {
  callNativeOutput,
  createNativeOutputSlots,
  createNativeWriteGuard,
  type NativeWriteGuard,
  openNativeHandle,
  readNativeErrorKind,
} from "./nativeCall";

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

const NATIVE_SQLITE_ERROR_KINDS = [
  "notadb",
  "eloop",
  "temp_file",
  "lock_lost",
  "busy",
  "storage_full",
  "invalid",
  "sqlite",
  "panic",
] as const;
export type NativeSqliteErrorKind = (typeof NATIVE_SQLITE_ERROR_KINDS)[number];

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

function toNativeError(
  envelopeBytes: Uint8Array,
  fallbackMessage: string,
  guard: NativeWriteGuard | undefined,
): Error {
  const envelope = parseNativeErrorEnvelope(envelopeBytes, fallbackMessage);
  const nativeError = new NativeSqliteError(
    readNativeErrorKind(NATIVE_SQLITE_ERROR_KINDS, envelope.kind, "sqlite"),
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
  guard: NativeWriteGuard | undefined,
): NativeSqliteDatabase {
  let closed = false;
  const slots = createNativeOutputSlots();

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
      const outputBytes = callNativeOutput({
        invoke: (outPtr, outLen) =>
          library.symbols.tearleads_native_sqlite_exec(
            handle,
            ptr(payload),
            BigInt(payload.byteLength),
            outPtr,
            outLen,
          ),
        library,
        slots,
        toError: (bytes) =>
          toNativeError(
            bytes,
            "Native SQLite statement execution failed.",
            guard,
          ),
      });
      guard?.clearError();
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
  const handle = openNativeHandle({
    invoke: library.symbols.tearleads_native_sqlite_open_memory,
    library,
    toError: (bytes) =>
      toNativeError(
        bytes,
        "Failed to open native in-memory SQLite database.",
        undefined,
      ),
  });
  return wrapHandle(library, handle, undefined);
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
  const guard = createNativeWriteGuard(
    options?.assertWritable,
    () =>
      new NativeSqliteError(
        "invalid",
        "Failed to allocate native SQLite write-guard callback.",
      ),
  );
  // Copy key into a dedicated tightly-sized buffer so subarray views and zeroing
  // never touch caller memory.
  const keyCopy = new Uint8Array(SQLITE_KEY_BYTES);
  keyCopy.set(key);
  let opened = false;
  try {
    const handle = openNativeHandle({
      invoke: (outHandle, outErrPtr, outErrLen) =>
        library.symbols.tearleads_native_sqlite_open_persistent(
          ptr(pathBytes),
          BigInt(pathBytes.byteLength),
          ptr(keyCopy),
          BigInt(keyCopy.byteLength),
          guard?.addr ?? 0n,
          outHandle,
          outErrPtr,
          outErrLen,
        ),
      library,
      toError: (bytes) =>
        toNativeError(
          bytes,
          `Failed to open native SQLite database at ${databaseFile}.`,
          guard,
        ),
    });
    opened = true;
    return wrapHandle(library, handle, guard);
  } finally {
    keyCopy.fill(0);
    if (!opened) {
      guard?.close();
    }
  }
}
