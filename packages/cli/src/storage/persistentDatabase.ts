import { resolve } from "node:path";
import {
  createExecSql,
  type ExecSqlClientLike,
  ensureLocalSchemaMigrated,
} from "@tearleads/client-sdk/sqlite";
import {
  type NativeSqliteDatabase,
  NativeSqliteError,
  openNativePersistentDatabase,
} from "@tearleads/core/native";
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

// Tracks open persistent database paths in this process so a second open of the
// same store fails fast and a repeated close on an earlier handle cannot touch
// a newer handle for the same path.
const openDatabaseTokens = new Map<string, symbol>();

function translateOpenError(databaseFile: string, error: unknown): unknown {
  if (error instanceof NativeSqliteError && error.kind === "notadb") {
    return new StoreUnreadableError(databaseFile, error);
  }
  return error;
}

/**
 * Opens the encrypted database at `databaseFile`, creating it if there is
 * none, and brings its schema to this build's version. A crash mid-write is
 * undone from the rollback journal here, on the next open; journal creation
 * and commit directory syncs are handled by SQLite's native Unix VFS.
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
  const pathKey = resolve(databaseFile);
  if (openDatabaseTokens.has(pathKey)) {
    throw new Error(`${databaseFile} is already open in this process.`);
  }
  const token = Symbol(pathKey);
  openDatabaseTokens.set(pathKey, token);

  let database: NativeSqliteDatabase | undefined;
  const close = () => {
    if (openDatabaseTokens.get(pathKey) !== token) return;
    openDatabaseTokens.delete(pathKey);
    database?.close();
  };

  try {
    database = openNativePersistentDatabase(databaseFile, key, {
      assertWritable: () => lock.assertHeld(),
    });
  } catch (error) {
    close();
    throw translateOpenError(databaseFile, error);
  }

  const opened = database;
  const client: ExecSqlClientLike = {
    exec: async (options) => opened.exec(options),
  };
  try {
    await ensureLocalSchemaMigrated(createExecSql(client));
  } catch (error) {
    close();
    throw error;
  }
  return { client, close };
}
