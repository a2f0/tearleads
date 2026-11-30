import {
  createExecSql,
  type ExecSqlClientLike,
  ensureLocalSchemaMigrated,
} from "@tearleads/client-sdk/sqlite";
import {
  execDatabaseStatement,
  loadSqlite3,
} from "@tearleads/sqlite-worker/load-sqlite3";
import { posixVfsFor } from "./posixSqliteVfs";
import type { StoreLock } from "./storageLock";

interface PersistentDatabaseOptions {
  /** Where the database lives; its directory must exist. */
  readonly databaseFile: string;
  /** The 32-byte key the database is encrypted under. */
  readonly key: Uint8Array;
  /** The store's lock, held by this process until after `close`. */
  readonly lock: StoreLock;
}

/**
 * Thrown when a store's database is not readable with the key it was opened
 * under: the file is damaged, or another key wrote it. Nothing is changed, so
 * the checkpoints it holds are only ever removed by an explicit clear.
 */
export class StoreUnreadableError extends Error {
  constructor(databaseFile: string, cause: unknown) {
    super(
      `The local data in ${databaseFile} cannot be read with this recovery key: the file is damaged, or was written with another key.`,
      { cause },
    );
    this.name = "StoreUnreadableError";
  }
}

const KEY_BYTES = 32;

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

function isNotADatabase(error: unknown): boolean {
  return error instanceof Error && error.message.includes("SQLITE_NOTADB");
}

/**
 * Opens the encrypted database at `databaseFile`, creating it if there is
 * none, and brings its schema to this build's version. A crash mid-write is
 * undone from the rollback journal here, on the next open.
 *
 * Fails, leaving the file as it was, when the key does not read it
 * (`StoreUnreadableError`) or a newer build wrote its schema.
 */
export async function openPersistentDatabase({
  databaseFile,
  key,
  lock,
}: PersistentDatabaseOptions): Promise<{
  readonly client: ExecSqlClientLike;
  close(): void;
}> {
  if (key.byteLength !== KEY_BYTES) {
    throw new Error(`A store key is ${KEY_BYTES} bytes.`);
  }
  const sqlite3 = await loadSqlite3();
  const vfs = posixVfsFor(sqlite3);
  const dismiss = vfs.admit(databaseFile, () => lock.assertHeld());
  /**
   * A failed statement as the file-system or lock error behind it, when there
   * is one, with SQLite's own error as its cause.
   */
  const explain = (error: unknown): unknown => {
    const behind = vfs.takeLastError();
    if (isNotADatabase(error))
      return new StoreUnreadableError(databaseFile, error);
    return behind instanceof Error
      ? new Error(behind.message, { cause: error })
      : error;
  };

  let database: InstanceType<typeof sqlite3.oo1.DB> | undefined;
  const close = () => {
    try {
      database?.close();
    } finally {
      dismiss();
    }
  };
  vfs.takeLastError();
  try {
    database = new sqlite3.oo1.DB(databaseFile, "c", vfs.cipherVfsName);
    database.exec("PRAGMA cipher='chacha20'");
    database.exec(`PRAGMA key='${toHex(key)}'`);
    // The codec does not encrypt temporary files, and the VFS refuses them.
    database.exec("PRAGMA temp_store=MEMORY");
    // A rollback journal needs no shared memory, which this VFS lacks.
    database.exec("PRAGMA journal_mode=DELETE");
    // The first read of the file: a wrong key or a damaged file fails here.
    database.exec("SELECT count(*) FROM sqlite_master");
  } catch (error) {
    close();
    throw explain(error);
  }

  const opened = database;
  const client: ExecSqlClientLike = {
    exec: async (options) => {
      // An error no statement collected, as from a failed close, is not this
      // statement's.
      vfs.takeLastError();
      try {
        return { rows: execDatabaseStatement(opened, options) };
      } catch (error) {
        throw explain(error);
      }
    },
  };
  try {
    await ensureLocalSchemaMigrated(createExecSql(client));
  } catch (error) {
    close();
    throw error;
  }
  return { client, close };
}
