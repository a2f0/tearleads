import type {
  CipherName,
  DatabasePersistenceMode,
} from "@tearleads/sqlite-worker/types";

type SqliteBindScalar = string | number | bigint | Uint8Array | null;

/**
 * Minimal structural prepared statement handle compatible with `sqlite3.wasm`
 * `oo1.Stmt`.
 */
export interface CoLocatedSqliteStatement {
  bind(values: ReadonlyArray<SqliteBindScalar>): unknown;
  step(): boolean;
  reset(clearBindings?: boolean): unknown;
  finalize(): unknown;
}

/**
 * Minimal structural SQLite database handle compatible with `sqlite3.wasm`
 * `oo1.DB`. Keeping this structural lets `@tearleads/client-sdk/sqlite` stay
 * decoupled from how a host bundles `sqlite3.wasm`.
 */
export interface CoLocatedSqliteDatabase {
  exec(
    sql: string,
    options?: {
      bind?: ReadonlyArray<SqliteBindScalar>;
      columnNames?: string[];
      rowMode?: "array";
      resultRows?: unknown[][];
    },
  ): unknown;
  prepare?(sql: string): CoLocatedSqliteStatement;
  changes?(total?: boolean): number;
  close(): void;
}

/** Backend hooks to open, close, and delete the worker-local SQLite handle. */
export interface CoLocatedDatabaseBackend {
  open(options: CoLocatedEngineOpenOptions): Promise<CoLocatedSqliteDatabase>;
  close(db: CoLocatedSqliteDatabase | null): Promise<void>;
  delete(
    db: CoLocatedSqliteDatabase | null,
    options?: CoLocatedEngineOpenOptions,
  ): Promise<void>;
}

/** Configuration required to open an encrypted database in the engine worker. */
export interface CoLocatedEngineOpenOptions {
  readonly dbName: string;
  readonly cipher: CipherName;
  readonly key: string;
  readonly persistence?: DatabasePersistenceMode;
  readonly scopeKey: string;
  /** Optional explicit 32-byte AES-256-GCM key for encrypted local blobs. */
  readonly blobKey?: Uint8Array;
  /** Optional device-local CRDT peer seed forwarded to `tearleads-engine-wasm`. */
  readonly runtimePeerSeed?: string;
}

/**
 * Returns a copy of {@link CoLocatedEngineOpenOptions} with `blobKey` omitted
 * so retained coordinator/worker metadata never holds plaintext key material.
 */
export function stripBlobKeyFromOpenOptions(
  openOptions: CoLocatedEngineOpenOptions,
): CoLocatedEngineOpenOptions {
  if (openOptions.blobKey === undefined) {
    return openOptions;
  }
  const { blobKey: _blobKey, ...sanitized } = openOptions;
  return sanitized;
}

/** Minimal Web Locks API interface required for leader election. */
export interface CoLocatedLockManager {
  request(
    name: string,
    callback: (lock: unknown) => Promise<void> | void,
  ): Promise<void>;
}

/** Optional Web Locks subset supporting non-blocking `{ ifAvailable: true }` acquisition. */
export interface CoLocatedIfAvailableLockManager {
  request(
    name: string,
    options: { readonly ifAvailable: true },
    callback: (lock: unknown) => Promise<void> | void,
  ): Promise<void>;
}

function resolveNavigatorLocksRequest(): {
  readonly locks: object;
  readonly requestFn: (...args: unknown[]) => unknown;
} | null {
  const nav = Reflect.get(globalThis, "navigator");
  const locks =
    typeof nav === "object" && nav !== null ? Reflect.get(nav, "locks") : null;
  if (typeof locks === "object" && locks !== null) {
    const requestFn = Reflect.get(locks, "request");
    if (typeof requestFn === "function") {
      return {
        locks,
        requestFn: requestFn as (...args: unknown[]) => unknown,
      };
    }
  }
  return null;
}

export function resolveOptionalIfAvailableLocks(): CoLocatedIfAvailableLockManager | null {
  const resolved = resolveNavigatorLocksRequest();
  if (!resolved) return null;
  return {
    request(name, options, callback) {
      return Promise.resolve(
        Reflect.apply(resolved.requestFn, resolved.locks, [
          name,
          options,
          callback,
        ]),
      ).then(() => undefined);
    },
  };
}

export function resolveDefaultLocks(): CoLocatedLockManager {
  const resolved = resolveNavigatorLocksRequest();
  if (resolved) {
    return {
      request(name, callback) {
        return Promise.resolve(
          Reflect.apply(resolved.requestFn, resolved.locks, [name, callback]),
        ).then(() => undefined);
      },
    };
  }
  throw new Error(
    "Web Locks API (navigator.locks) is required for multi-tab engine worker coordination.",
  );
}
