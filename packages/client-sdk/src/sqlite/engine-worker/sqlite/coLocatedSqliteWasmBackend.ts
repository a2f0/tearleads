import {
  closeDatabase,
  deleteDatabase,
  initDatabase,
  loadSqlite3,
} from "@tearleads/sqlite-worker/load-sqlite3";
import { purgeOpfsSqliteDatabase } from "@tearleads/sqlite-worker/purge-opfs-database";
import {
  clearLastSqliteVfsError,
  takeLastSqliteVfsError,
} from "@tearleads/sqlite-worker/vfs-error";
import type {
  CoLocatedDatabaseBackend,
  CoLocatedSqliteDatabase,
  CoLocatedSqliteStatement,
} from "../protocol";
import {
  type SqliteRowMemory,
  sqliteRowMemoryOf,
  stepRowsInto,
} from "./sqliteRowStream";
import { classifySql, SqliteStatementCache } from "./sqliteStatementCache";

type SqliteWasmDb = Awaited<ReturnType<typeof initDatabase>>;

/** How the backend opens and tears down its `sqlite3.wasm` connection. */
export interface SqliteWasmLifecycle {
  readonly initDatabase: typeof initDatabase;
  readonly closeDatabase: typeof closeDatabase;
  readonly deleteDatabase: typeof deleteDatabase;
}

interface OpenSqliteWasmDb {
  readonly db: SqliteWasmDb;
  readonly statements: SqliteStatementCache;
}

const openDbByHandle = new WeakMap<CoLocatedSqliteDatabase, OpenSqliteWasmDb>();

/** Finalizes the cached statements of `handle` and returns its connection. */
function releaseForTeardown(
  handle: CoLocatedSqliteDatabase | null,
): SqliteWasmDb | null {
  const open = handle ? openDbByHandle.get(handle) : undefined;
  open?.statements.clear();
  return open?.db ?? null;
}

type ExecOptions = Parameters<CoLocatedSqliteDatabase["exec"]>[1];

function execUncached(
  db: SqliteWasmDb,
  sql: string,
  options: ExecOptions,
): unknown {
  if (!options) {
    return db.exec(sql);
  }
  const bind = options.bind !== undefined ? { bind: [...options.bind] } : {};
  if (options.rowMode === "array" && options.resultRows !== undefined) {
    const rows: (string | number | bigint | Uint8Array | null)[][] = [];
    db.exec(sql, {
      ...bind,
      ...(options.columnNames !== undefined
        ? { columnNames: options.columnNames }
        : {}),
      resultRows: rows,
      rowMode: "array",
    });
    options.resultRows.push(...rows);
    return rows;
  }
  return db.exec(sql, bind);
}

function attachVfsErrorCause(error: unknown, vfsError: unknown): unknown {
  if (
    vfsError === undefined ||
    vfsError === error ||
    !(error instanceof Error) ||
    error.cause !== undefined
  ) {
    return error;
  }
  if (Object.isExtensible(error)) {
    Object.defineProperty(error, "cause", {
      configurable: true,
      enumerable: false,
      value: vfsError,
      writable: true,
    });
    return error;
  }
  return new Error(error.message, { cause: vfsError });
}

function runWithVfsErrorCapture<T>(run: () => T): T {
  clearLastSqliteVfsError();
  try {
    return run();
  } catch (error: unknown) {
    throw attachVfsErrorCause(error, takeLastSqliteVfsError());
  } finally {
    clearLastSqliteVfsError();
  }
}

function wrapSqliteWasmDb(
  db: SqliteWasmDb,
  memory: SqliteRowMemory | null,
): CoLocatedSqliteDatabase {
  const statements = new SqliteStatementCache((sql) => db.prepare(sql));
  const handle: CoLocatedSqliteDatabase = {
    changes(total) {
      return db.changes(total);
    },
    close() {
      statements.clear();
      db.close();
    },
    exec(sql, options) {
      return runWithVfsErrorCapture(() => {
        const kind = classifySql(sql);
        if (
          kind === "cacheable" &&
          options?.rowMode === "array" &&
          options.resultRows !== undefined
        ) {
          const rows = statements.run(sql, options.bind, options.columnNames);
          for (const row of rows) {
            options.resultRows.push(row);
          }
          return rows;
        }
        if (kind === "other") {
          // DDL, PRAGMA, ROLLBACK, or several statements: the schema the cached
          // statements were compiled for may be about to change.
          statements.clear();
        }
        return execUncached(db, sql, options);
      });
    },
    ...(memory !== null
      ? {
          execInto(sql, bind, sink) {
            if (classifySql(sql) !== "cacheable") {
              return false;
            }
            runWithVfsErrorCapture(() => {
              statements.use(sql, (statement) =>
                stepRowsInto(statement, bind, sink, memory),
              );
            });
            return true;
          },
        }
      : {}),
    prepare(sql): CoLocatedSqliteStatement {
      if (classifySql(sql) === "other") {
        statements.clear();
      }
      const stmt = runWithVfsErrorCapture(() => db.prepare(sql));
      return {
        bind(values) {
          return stmt.bind([...values]);
        },
        finalize() {
          return stmt.finalize();
        },
        reset(clearBindings) {
          return stmt.reset(clearBindings);
        },
        step() {
          return runWithVfsErrorCapture(() => stmt.step());
        },
      };
    },
  };
  openDbByHandle.set(handle, { db, statements });
  return handle;
}

/**
 * Creates a production {@link CoLocatedDatabaseBackend} wired to
 * `@tearleads/sqlite-worker/load-sqlite3` (`opfs-sahpool` + SQLite3MultipleCiphers
 * cipher VFS in browser Dedicated Workers, or in-memory SQLite3MultipleCiphers).
 * `sqlite` exists so tests can observe the connection the backend opens.
 */
export function createSqliteWasmCoLocatedBackend(
  sqlite: SqliteWasmLifecycle = { closeDatabase, deleteDatabase, initDatabase },
): CoLocatedDatabaseBackend {
  return {
    async open(options) {
      // Loaded first: nothing is open yet if it fails.
      const memory = sqliteRowMemoryOf(await loadSqlite3());
      const db = await sqlite.initDatabase({
        cipher: options.cipher,
        dbName: options.dbName,
        key: options.key,
        ...(options.persistence !== undefined
          ? { persistence: options.persistence }
          : {}),
      });
      return wrapSqliteWasmDb(db, memory);
    },
    close(db) {
      return sqlite.closeDatabase(releaseForTeardown(db));
    },
    async delete(db, options) {
      await sqlite.deleteDatabase(releaseForTeardown(db));
      if (options?.persistence === "opfs-sahpool") {
        await purgeOpfsSqliteDatabase(options.dbName);
      }
    },
  };
}
