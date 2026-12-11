import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  type NativeSqlBind,
  type NativeSqliteDatabase,
  type NativeSqlRowMode,
  type NativeSqlRowValue,
  openNativeMemoryDatabase,
  openNativePersistentDatabase,
} from "@tearleads/core/native";

const DATABASE_NOT_INITIALIZED_MESSAGE = "Database has not been initialized.";
const CONNECTION_SUPERSEDED_MESSAGE =
  "Native SQLite connection was superseded by another page.";
const MAX_EVICTED_CONNECTIONS = 64;
const MAX_MEMORY_CONNECTIONS = 16;
const SQLITE_KEY_BYTES = 32;
const HEX_KEY_PATTERN = /^[0-9a-fA-F]{64}$/u;

export interface NativeSqliteBackend {
  readonly openMemory: () => NativeSqliteDatabase;
  readonly openPersistent: (
    databaseFile: string,
    key: Uint8Array,
  ) => NativeSqliteDatabase;
}

export interface NativeSqliteManagerOptions {
  readonly backend?: NativeSqliteBackend | undefined;
  readonly hasSiblingOpenPersistent?: (() => boolean) | undefined;
  readonly onWipeBlobs?: (() => Promise<void>) | undefined;
  readonly sqliteDir: string;
}

export interface NativeSqliteRpcRequest {
  readonly connectionId: string;
  readonly method:
    | "close"
    | "delete"
    | "exec"
    | "init"
    | "ping"
    | "prepareDelete"
    | "wipeStorage";
  readonly params?: unknown;
}

export type NativeSqliteRpcResponse =
  | { readonly message: "pong"; readonly ok: true }
  | { readonly ok: true }
  | {
      readonly ok: true;
      readonly rows: Array<
        Record<string, NativeSqlRowValue> | NativeSqlRowValue[]
      >;
    }
  | {
      readonly connectionLost?: boolean | undefined;
      readonly message: string;
      readonly ok: false;
    };

interface ActiveConnection {
  readonly db: NativeSqliteDatabase;
  readonly filePath: string | null;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}

/**
 * Decodes a canonical 32-byte base64 (local keyring `sqliteKey`) or 64-char
 * hex key for `openNativePersistentDatabase`. Non-canonical passphrases are
 * rejected rather than silently weakened with an unsalted hash.
 */
export function deriveNativeSqliteKey(rawKey: string): Uint8Array {
  const base64Bytes = Buffer.from(rawKey, "base64");
  if (
    base64Bytes.byteLength === SQLITE_KEY_BYTES &&
    base64Bytes.toString("base64") === rawKey
  ) {
    return new Uint8Array(base64Bytes);
  }
  if (HEX_KEY_PATTERN.test(rawKey)) {
    return new Uint8Array(Buffer.from(rawKey, "hex"));
  }
  throw new Error(
    "Persistent native SQLite key must be a 32-byte base64 or 64-character hex key.",
  );
}

function isBindValue(value: unknown): value is NativeSqlRowValue {
  return (
    value === null || typeof value === "string" || typeof value === "number"
  );
}

function parseSqlBind(value: unknown): NativeSqlBind | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (Array.isArray(value)) {
    if (!value.every(isBindValue)) {
      throw new Error(
        "SQLite array bind values must be string, number, or null.",
      );
    }
    return value;
  }
  if (typeof value === "object" && value !== null) {
    const record: Record<string, NativeSqlRowValue> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (!isBindValue(entry)) {
        throw new Error(
          `SQLite bind value for ${key} must be string, number, or null.`,
        );
      }
      record[key] = entry;
    }
    return record;
  }
  throw new Error("SQLite bind parameter must be an array or plain object.");
}

function parseInitParams(value: unknown): {
  readonly cipher: string;
  readonly dbName: string;
  readonly key: string;
  readonly persistence: "memory" | "opfs-sahpool";
} {
  if (typeof value !== "object" || value === null) {
    throw new Error("SQLite init params must be an object.");
  }
  const dbName = Reflect.get(value, "dbName");
  const cipher = Reflect.get(value, "cipher");
  const key = Reflect.get(value, "key");
  const persistence = Reflect.get(value, "persistence");
  if (typeof dbName !== "string" || dbName.trim().length === 0) {
    throw new Error("SQLite init requires a non-empty dbName.");
  }
  if (typeof cipher !== "string" || cipher.length === 0) {
    throw new Error("SQLite init requires a cipher.");
  }
  if (typeof key !== "string") {
    throw new Error("SQLite init requires a string key.");
  }
  if (
    persistence !== undefined &&
    persistence !== "memory" &&
    persistence !== "opfs-sahpool"
  ) {
    throw new Error("SQLite init received an invalid persistence mode.");
  }
  return {
    cipher,
    dbName,
    key,
    persistence: persistence ?? "memory",
  };
}

function parseExecParams(value: unknown): {
  readonly bind: NativeSqlBind | undefined;
  readonly rowMode: NativeSqlRowMode;
  readonly sql: string;
} {
  if (typeof value !== "object" || value === null) {
    throw new Error("SQLite exec params must be an object.");
  }
  const sql = Reflect.get(value, "sql");
  const bind = Reflect.get(value, "bind");
  const rowMode = Reflect.get(value, "rowMode");
  if (typeof sql !== "string" || sql.length === 0) {
    throw new Error("SQLite exec requires a non-empty SQL string.");
  }
  if (rowMode !== undefined && rowMode !== "object" && rowMode !== "array") {
    throw new Error("SQLite exec received an invalid rowMode.");
  }
  return {
    bind: parseSqlBind(bind),
    rowMode: rowMode ?? "object",
    sql,
  };
}

async function unlinkIfPresent(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error) {
    const code =
      typeof error === "object" && error !== null
        ? Reflect.get(error, "code")
        : undefined;
    if (code !== "ENOENT") {
      throw error;
    }
  }
}

/**
 * Manages native `SQLite3MultipleCiphers` handles in the Electrobun Bun main
 * process. Statements execute synchronously via native C FFI (single-bundle
 * Electrobun main-process packaging precludes spawning an extra Bun worker
 * entrypoint; full background sync/FTS work moves onto Rust's native worker
 * thread pool when engine commands replace raw SQL).
 */
export class NativeSqliteManager {
  private readonly backend: NativeSqliteBackend;
  private readonly connections = new Map<string, ActiveConnection>();
  private readonly evictedConnectionIds = new Set<string>();
  private readonly hasSiblingOpenPersistent: (() => boolean) | undefined;
  private readonly lastPersistentFileByConnection = new Map<string, string>();
  private readonly onWipeBlobs: (() => Promise<void>) | undefined;
  private readonly sqliteDir: string;

  constructor(options: NativeSqliteManagerOptions) {
    this.sqliteDir = options.sqliteDir;
    this.hasSiblingOpenPersistent = options.hasSiblingOpenPersistent;
    this.onWipeBlobs = options.onWipeBlobs;
    this.backend = options.backend ?? {
      openMemory: openNativeMemoryDatabase,
      openPersistent: (databaseFile, key) =>
        openNativePersistentDatabase(databaseFile, key),
    };
  }

  hasOpenPersistentConnection(): boolean {
    for (const active of this.connections.values()) {
      if (active.filePath !== null) {
        return true;
      }
    }
    return false;
  }

  closeAll(): void {
    for (const connectionId of [...this.connections.keys()]) {
      this.closeConnection(connectionId);
    }
    this.evictedConnectionIds.clear();
    this.lastPersistentFileByConnection.clear();
  }

  /** Closes all native SQLite handles and removes only the SQLite directory. */
  async wipeOwnStorage(): Promise<void> {
    this.closeAll();
    await rm(this.sqliteDir, { force: true, recursive: true });
  }

  /**
   * Device reset hook (`DeviceResetGate` runs before any app database mounts):
   * closes any remaining native SQLite handles, removes the persistent SQLite
   * directory, and wipes native disk blobs.
   */
  async wipeAllStorage(): Promise<void> {
    await this.wipeOwnStorage();
    await this.onWipeBlobs?.();
  }

  async handleRequest(
    request: NativeSqliteRpcRequest,
  ): Promise<NativeSqliteRpcResponse> {
    try {
      switch (request.method) {
        case "ping":
          return { message: "pong", ok: true };
        case "init":
          return this.handleInit(request.connectionId, request.params);
        case "exec":
          return this.handleExec(request.connectionId, request.params);
        case "close":
          this.closeConnection(request.connectionId);
          return { ok: true };
        case "prepareDelete":
          return { ok: true };
        case "delete":
          return await this.handleDelete(request.connectionId);
        case "wipeStorage":
          return await this.handleWipeStorage(request.connectionId);
        default:
          return {
            message: `Unsupported SQLite method: ${String(request.method)}`,
            ok: false,
          };
      }
    } catch (error) {
      return {
        message: errorMessage(error),
        ok: false,
      };
    }
  }

  private recordEvictedConnection(connectionId: string): void {
    this.evictedConnectionIds.delete(connectionId);
    if (this.evictedConnectionIds.size >= MAX_EVICTED_CONNECTIONS) {
      const oldest = this.evictedConnectionIds.values().next().value;
      if (oldest !== undefined) {
        this.evictedConnectionIds.delete(oldest);
      }
    }
    this.evictedConnectionIds.add(connectionId);
  }

  private closeConnection(connectionId: string): ActiveConnection | null {
    this.evictedConnectionIds.delete(connectionId);
    const active = this.connections.get(connectionId);
    if (!active) {
      return null;
    }
    this.connections.delete(connectionId);
    active.db.close();
    return active;
  }

  private closeConnectionsForFile(filePath: string, markEvicted = false): void {
    for (const [connectionId, active] of [...this.connections.entries()]) {
      if (active.filePath === filePath) {
        this.closeConnection(connectionId);
        if (markEvicted) {
          this.recordEvictedConnection(connectionId);
        }
      }
    }
  }

  private evictOldestMemoryConnectionIfFull(): void {
    let memoryCount = 0;
    let oldestMemoryId: string | undefined;
    for (const [id, active] of this.connections.entries()) {
      if (active.filePath === null) {
        memoryCount += 1;
        oldestMemoryId ??= id;
      }
    }
    if (memoryCount >= MAX_MEMORY_CONNECTIONS && oldestMemoryId !== undefined) {
      this.closeConnection(oldestMemoryId);
    }
  }

  private handleInit(
    connectionId: string,
    rawParams: unknown,
  ): NativeSqliteRpcResponse {
    const params = parseInitParams(rawParams);
    this.closeConnection(connectionId);

    if (params.persistence === "memory") {
      this.lastPersistentFileByConnection.delete(connectionId);
      this.evictOldestMemoryConnectionIfFull();
      const db = this.backend.openMemory();
      this.connections.set(connectionId, { db, filePath: null });
      return { ok: true };
    }

    if (params.cipher !== "chacha20") {
      return {
        message: `Unsupported native SQLite cipher: ${params.cipher}`,
        ok: false,
      };
    }
    if (params.key.length === 0) {
      return {
        message: "Persistent native SQLite requires a non-empty cipher key.",
        ok: false,
      };
    }

    mkdirSync(this.sqliteDir, { mode: 0o700, recursive: true });
    const filePath = join(
      this.sqliteDir,
      `${sha256Hex(params.dbName)}.sqlite3`,
    );
    // A renderer reload or bfcache navigation keeps this main process alive;
    // release any stale handle for the same file before reopening so the native
    // path guard never trips `already open in this process`, and mark the
    // superseded connection so a later bfcache restore can reopen cleanly.
    this.closeConnectionsForFile(filePath, true);

    const keyBytes = deriveNativeSqliteKey(params.key);
    try {
      const db = this.backend.openPersistent(filePath, keyBytes);
      this.connections.set(connectionId, { db, filePath });
      this.lastPersistentFileByConnection.set(connectionId, filePath);
      return { ok: true };
    } finally {
      keyBytes.fill(0);
    }
  }

  private handleExec(
    connectionId: string,
    rawParams: unknown,
  ): NativeSqliteRpcResponse {
    const active = this.connections.get(connectionId);
    if (!active) {
      if (this.evictedConnectionIds.has(connectionId)) {
        return {
          connectionLost: true,
          message: CONNECTION_SUPERSEDED_MESSAGE,
          ok: false,
        };
      }
      return {
        message: DATABASE_NOT_INITIALIZED_MESSAGE,
        ok: false,
      };
    }
    const params = parseExecParams(rawParams);
    const result = active.db.exec({
      bind: params.bind,
      rowMode: params.rowMode,
      sql: params.sql,
    });
    return {
      ok: true,
      rows: result.rows,
    };
  }

  private async handleDelete(
    connectionId: string,
  ): Promise<NativeSqliteRpcResponse> {
    const closed = this.closeConnection(connectionId);
    const targetFilePath =
      closed?.filePath ??
      this.lastPersistentFileByConnection.get(connectionId) ??
      null;
    this.lastPersistentFileByConnection.delete(connectionId);
    if (targetFilePath) {
      this.closeConnectionsForFile(targetFilePath);
      for (const [id, remembered] of [
        ...this.lastPersistentFileByConnection.entries(),
      ]) {
        if (remembered === targetFilePath) {
          this.lastPersistentFileByConnection.delete(id);
        }
      }
      await Promise.all([
        unlinkIfPresent(targetFilePath),
        unlinkIfPresent(`${targetFilePath}-journal`),
        unlinkIfPresent(`${targetFilePath}-wal`),
        unlinkIfPresent(`${targetFilePath}-shm`),
      ]);
    }
    return { ok: true };
  }

  private async handleWipeStorage(
    connectionId: string,
  ): Promise<NativeSqliteRpcResponse> {
    const active = this.connections.get(connectionId);
    if (
      (active?.filePath !== null && active !== undefined) ||
      this.hasSiblingOpenPersistent?.()
    ) {
      return {
        message:
          "Cannot wipe storage while this connection or a sibling native engine holds an open persistent database.",
        ok: false,
      };
    }
    await this.wipeAllStorage();
    return { ok: true };
  }
}
