export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function prop(obj: Record<string, unknown>, key: string): unknown {
  return obj[key];
}

/**
 * Minimal synchronous SQLite database handle compatible with `sqlite3.wasm`
 * `oo1.DB`. Adapters serving 64-bit SQLite integers beyond
 * `Number.MAX_SAFE_INTEGER` must return them as `bigint` (e.g. `sqlite3.wasm`
 * BigInt support or `bun:sqlite` `{ safeIntegers: true }`).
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

type WireSqlValue =
  | null
  | { readonly t: "i"; readonly v: string | number }
  | { readonly t: "r"; readonly v: number }
  | { readonly t: "s"; readonly v: string }
  | { readonly t: "b"; readonly v: string };

interface WireSqlRequest {
  readonly sql: string;
  readonly bindings: ReadonlyArray<WireSqlValue>;
}

interface WireBlobRequest {
  readonly op: string;
  readonly key?: string;
  readonly data?: string;
}

const UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});
const UTF8_ENCODER = new TextEncoder();

export function encodeUtf8(text: string): Uint8Array {
  return UTF8_ENCODER.encode(text);
}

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

function decodeWireBind(val: WireSqlValue): EngineWasmBindScalar {
  if (val === null) {
    return null;
  }
  switch (val.t) {
    case "i": {
      const parsed = typeof val.v === "string" ? BigInt(val.v) : BigInt(val.v);
      if (
        parsed >= BigInt(Number.MIN_SAFE_INTEGER) &&
        parsed <= BigInt(Number.MAX_SAFE_INTEGER)
      ) {
        return Number(parsed);
      }
      return parsed;
    }
    case "r":
      return val.v;
    case "s":
      return val.v;
    case "b":
      return decodeBase64(val.v);
  }
}

function encodeWireCell(raw: unknown): WireSqlValue {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw === "bigint") {
    return { t: "i", v: raw.toString() };
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      throw new Error(
        `Non-finite SQLite number in engine-wasm bridge: ${String(raw)}`,
      );
    }
    // `oo1.DB.exec()` surfaces both SQLite INTEGER and whole-number REAL cells
    // as JS `number`; normalizing safe integers to `"i"` matches Tearleads'
    // 75-table schema (which has zero REAL/FLOAT/NUMERIC columns) and `.tbu`
    // JSON semantics. Ad-hoc floating-point expressions (e.g. AVG/julianday)
    // returning whole numbers also normalize to `"i"` and are unsupported here.
    if (Number.isInteger(raw)) {
      if (!Number.isSafeInteger(raw)) {
        throw new Error(
          `Unsafe integer number in engine-wasm bridge (${String(raw)}); enable BigInt mode on the SQLite adapter`,
        );
      }
      return { t: "i", v: String(raw) };
    }
    return { t: "r", v: raw };
  }
  if (typeof raw === "string") {
    return { t: "s", v: raw };
  }
  if (raw instanceof Uint8Array) {
    return { t: "b", v: encodeBase64(raw) };
  }
  if (ArrayBuffer.isView(raw)) {
    return {
      t: "b",
      v: encodeBase64(
        new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
      ),
    };
  }
  throw new Error(
    `Unsupported SQLite result cell type in engine-wasm bridge: ${typeof raw}`,
  );
}

function classifySqlError(error: unknown): {
  readonly kind: "busy" | "io";
  readonly message: string;
} {
  const message =
    error instanceof Error && error.message.length > 0
      ? error.message
      : String(error);
  const lower = message.toLowerCase();
  const isBusy =
    lower.includes("sqlite_busy") ||
    lower.includes("database is locked") ||
    lower.includes("sqlite_locked");
  return { kind: isBusy ? "busy" : "io", message };
}

function parseWireSqlBinding(item: unknown): WireSqlValue {
  if (item === null) {
    return null;
  }
  if (!isRecord(item)) {
    throw new Error("Invalid host SQL binding value");
  }
  const t = prop(item, "t");
  const v = prop(item, "v");
  if (typeof t !== "string") {
    throw new Error("Invalid host SQL binding value");
  }
  if (t === "i" && (typeof v === "string" || typeof v === "number")) {
    return { t: "i", v };
  }
  if (t === "r" && typeof v === "number") {
    return { t: "r", v };
  }
  if (t === "s" && typeof v === "string") {
    return { t: "s", v };
  }
  if (t === "b" && typeof v === "string") {
    return { t: "b", v };
  }
  throw new Error(`Unsupported host SQL binding tag '${t}'`);
}

function parseWireSqlRequest(raw: unknown): WireSqlRequest {
  if (!isRecord(raw)) {
    throw new Error("Invalid host SQL request payload");
  }
  const sql = prop(raw, "sql");
  const rawBindings = prop(raw, "bindings");
  if (typeof sql !== "string" || !Array.isArray(rawBindings)) {
    throw new Error("Invalid host SQL request payload");
  }
  return {
    bindings: rawBindings.map(parseWireSqlBinding),
    sql,
  };
}

function parseWireBlobRequest(raw: unknown): WireBlobRequest {
  if (!isRecord(raw)) {
    throw new Error("Invalid host blob request payload");
  }
  const op = prop(raw, "op");
  if (typeof op !== "string") {
    throw new Error("Invalid host blob request payload");
  }
  const data = prop(raw, "data");
  const key = prop(raw, "key");
  return {
    ...(typeof data === "string" ? { data } : {}),
    ...(typeof key === "string" ? { key } : {}),
    op,
  };
}

/** Executes one Rust `host_sql_exec` JSON request synchronously on `db`. */
export function executeHostSqlJson(
  db: EngineWasmSqliteDatabase,
  requestBytes: Uint8Array,
): Uint8Array {
  try {
    const raw: unknown = JSON.parse(decodeUtf8(requestBytes));
    const parsed = parseWireSqlRequest(raw);
    const bindings = parsed.bindings.map(decodeWireBind);
    const columnNames: string[] = [];
    const resultRows: unknown[][] = [];
    const beforeTotal =
      typeof db.changes === "function" ? db.changes(true) : null;
    db.exec(parsed.sql, {
      ...(bindings.length > 0 ? { bind: bindings } : {}),
      columnNames,
      resultRows,
      rowMode: "array",
    });
    const rows = resultRows.map((row) => row.map(encodeWireCell));
    const afterTotal =
      typeof db.changes === "function" ? db.changes(true) : null;
    const rowsAffected =
      beforeTotal !== null && afterTotal !== null
        ? Math.max(0, afterTotal - beforeTotal)
        : 0;
    return encodeUtf8(
      JSON.stringify({
        columns: columnNames,
        ok: true,
        rows,
        rowsAffected,
      }),
    );
  } catch (error: unknown) {
    const classified = classifySqlError(error);
    return encodeUtf8(
      JSON.stringify({
        kind: classified.kind,
        message: classified.message,
        ok: false,
      }),
    );
  }
}

/** Executes one Rust `host_blob_op` JSON request synchronously on `blobs`. */
export function executeHostBlobJson(
  blobs: EngineWasmBlobStore,
  requestBytes: Uint8Array,
): Uint8Array {
  try {
    const raw: unknown = JSON.parse(decodeUtf8(requestBytes));
    const parsed = parseWireBlobRequest(raw);
    const key = parsed.key ?? "";
    switch (parsed.op) {
      case "read": {
        const bytes = blobs.readBlob(key);
        return encodeUtf8(
          JSON.stringify({
            data: bytes === null ? null : encodeBase64(bytes),
            ok: true,
          }),
        );
      }
      case "write": {
        if (typeof parsed.data !== "string") {
          return encodeUtf8(
            JSON.stringify({ message: "missing blob data", ok: false }),
          );
        }
        blobs.writeBlob(key, decodeBase64(parsed.data));
        return encodeUtf8(JSON.stringify({ ok: true }));
      }
      case "delete": {
        blobs.deleteBlob(key);
        return encodeUtf8(JSON.stringify({ ok: true }));
      }
      default:
        return encodeUtf8(
          JSON.stringify({
            message: `unknown blob op '${parsed.op}'`,
            ok: false,
          }),
        );
    }
  } catch (error: unknown) {
    const message =
      error instanceof Error && error.message.length > 0
        ? error.message
        : String(error);
    return encodeUtf8(JSON.stringify({ message, ok: false }));
  }
}
