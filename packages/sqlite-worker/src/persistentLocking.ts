import type { Sqlite3Static } from "@tearleads/sqlite-instance";

type Database = InstanceType<Sqlite3Static["oo1"]["DB"]>;

/**
 * The most bytes the rollback journal keeps between transactions. A connection
 * that holds its lock keeps the journal file, so without a limit one large
 * transaction (a backup restore) would leave a journal of its size behind.
 * An ordinary document save journals well under 200 KiB.
 */
export const PERSISTENT_JOURNAL_SIZE_LIMIT_BYTES = 1_048_576;

/**
 * Makes a persistent connection hold its file lock until it closes
 * (`locking_mode=EXCLUSIVE`).
 *
 * Without this SQLite takes and drops the lock around every statement that
 * runs outside a transaction, and each time re-reads the first page and the
 * file size through the OPFS access handle to learn whether another
 * connection changed the file. No other connection can: the SAHPool holds an
 * exclusive access handle on every file of the database's directory for as
 * long as it is installed, so no other worker or tab can open the file, and
 * the pool refuses a second connection in this worker once this one holds its
 * lock. With the lock held, a read whose pages are cached touches no access
 * handle.
 *
 * It also makes SQLite keep one rollback journal for the connection's
 * lifetime, ending each transaction by zeroing the journal's header instead
 * of deleting the file; {@link PERSISTENT_JOURNAL_SIZE_LIMIT_BYTES} bounds
 * what stays. A journal whose header is zeroed is not replayed, and one left
 * by a worker that died mid-transaction is, by this or any later connection,
 * whatever its locking mode.
 *
 * Fails, closing `db`, rather than leave the connection in the slower mode
 * unnoticed.
 */
export function holdPersistentDatabaseLock(db: Database): void {
  try {
    applyPersistentLocking(db);
  } catch (error) {
    db.close();
    throw error;
  }
}

function applyPersistentLocking(db: Database): void {
  const mode = db.selectValue("PRAGMA locking_mode=EXCLUSIVE");
  if (mode !== "exclusive") {
    throw new Error(
      `SQLite did not enter exclusive locking mode (locking_mode=${String(mode)}).`,
    );
  }
  const limit = db.selectValue(
    `PRAGMA journal_size_limit=${PERSISTENT_JOURNAL_SIZE_LIMIT_BYTES}`,
  );
  if (Number(limit) !== PERSISTENT_JOURNAL_SIZE_LIMIT_BYTES) {
    throw new Error(
      `SQLite did not accept the journal size limit (journal_size_limit=${String(limit)}).`,
    );
  }
}
