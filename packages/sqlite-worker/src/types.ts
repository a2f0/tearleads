export type CipherName =
  | "sqlcipher"
  | "chacha20"
  | "aes128cbc"
  | "aes256cbc"
  | "ascon128";

/**
 * Where the database file lives.
 *
 * - `"memory"`: transient in-memory database. Wiped on every reload / worker
 *   restart.
 * - `"opfs-sahpool"`: persistent database backed by the OPFS SyncAccessHandle
 *   Pool VFS. Survives reloads (including hard / shift+reload) because the bytes
 *   live in the Origin Private File System, not in the worker heap or the HTTP
 *   cache. Requires neither `SharedArrayBuffer` nor COOP/COEP headers.
 *
 * When `"opfs-sahpool"` is requested but OPFS is unavailable (or the VFS fails
 * to install), `initDatabase` throws rather than silently degrading to memory —
 * persistence is opt-in and a missing backend is treated as a hard error.
 */
export type DatabasePersistenceMode = "memory" | "opfs-sahpool";

export interface DatabaseWorkerInitOptions {
  dbName: string;
  cipher: CipherName;
  key: string;
  /**
   * Storage backend for the database. Defaults to `"memory"` for callers that
   * do not opt into persistence.
   */
  persistence?: DatabasePersistenceMode;
}

export type SqliteBindValue = string | number | null;
export type SqliteBind =
  | Record<string, SqliteBindValue>
  | ReadonlyArray<SqliteBindValue>;
export type SqliteRowMode = "object" | "array";
export type SqliteObjectRow = Record<string, SqliteBindValue>;
export type SqliteArrayRow = SqliteBindValue[];
export type SqliteRow = SqliteObjectRow | SqliteArrayRow;

export interface DatabaseWorkerExecOptions {
  sql: string;
  bind?: SqliteBind;
  rowMode?: SqliteRowMode;
}

/**
 * Canonical busy-database error string classified by `isDatabaseTransactionBusyError`
 * and `classifyDatabaseFailure`.
 */
export const DATABASE_TRANSACTION_BUSY_MESSAGE =
  "Another connection held a transaction on this database; the statement did not run.";
