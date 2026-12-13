import {
  closeDatabase,
  deleteDatabase,
  initDatabase,
} from "@tearleads/sqlite-worker/load-sqlite3";
import { purgeOpfsSqliteDatabase } from "@tearleads/sqlite-worker/purge-opfs-database";
import type {
  CoLocatedDatabaseBackend,
  CoLocatedSqliteDatabase,
  CoLocatedSqliteStatement,
} from "./protocol";

type SqliteWasmDb = Awaited<ReturnType<typeof initDatabase>>;

const rawDbByHandle = new WeakMap<CoLocatedSqliteDatabase, SqliteWasmDb>();

function wrapSqliteWasmDb(db: SqliteWasmDb): CoLocatedSqliteDatabase {
  const handle: CoLocatedSqliteDatabase = {
    changes(total) {
      return db.changes(total);
    },
    close() {
      db.close();
    },
    exec(sql, options) {
      if (!options) {
        return db.exec(sql);
      }
      if (options.rowMode === "array" && options.resultRows !== undefined) {
        const rows: (string | number | bigint | Uint8Array | null)[][] = [];
        db.exec(sql, {
          ...(options.bind !== undefined ? { bind: [...options.bind] } : {}),
          ...(options.columnNames !== undefined
            ? { columnNames: options.columnNames }
            : {}),
          resultRows: rows,
          rowMode: "array",
        });
        options.resultRows.push(...rows);
        return rows;
      }
      return db.exec(sql, {
        ...(options.bind !== undefined ? { bind: [...options.bind] } : {}),
      });
    },
    prepare(sql): CoLocatedSqliteStatement {
      const stmt = db.prepare(sql);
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
          return stmt.step();
        },
      };
    },
  };
  rawDbByHandle.set(handle, db);
  return handle;
}

/**
 * Creates a production {@link CoLocatedDatabaseBackend} wired to
 * `@tearleads/sqlite-worker/load-sqlite3` (`opfs-sahpool` + SQLite3MultipleCiphers
 * cipher VFS in browser Dedicated Workers, or in-memory SQLite3MultipleCiphers).
 */
export function createSqliteWasmCoLocatedBackend(): CoLocatedDatabaseBackend {
  return {
    async open(options) {
      const db = await initDatabase({
        cipher: options.cipher,
        dbName: options.dbName,
        key: options.key,
        ...(options.persistence !== undefined
          ? { persistence: options.persistence }
          : {}),
      });
      return wrapSqliteWasmDb(db);
    },
    close(db) {
      return closeDatabase(db ? (rawDbByHandle.get(db) ?? null) : null);
    },
    async delete(db, options) {
      await deleteDatabase(db ? (rawDbByHandle.get(db) ?? null) : null);
      if (options?.persistence === "opfs-sahpool") {
        await purgeOpfsSqliteDatabase(options.dbName);
      }
    },
  };
}
