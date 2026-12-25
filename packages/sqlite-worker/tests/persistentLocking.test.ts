// What holding the file lock for a persistent connection's lifetime
// (`locking_mode=EXCLUSIVE`, set by `initDatabase`) changes, measured against
// the real OPFS-SAHPool VFS and SQLite3MultipleCiphers over an in-memory OPFS:
// which access-handle calls a statement costs, what a second connection may
// do, and what becomes of the rollback journal the connection now keeps.
import { afterEach, expect, test } from "bun:test";
import {
  closeDatabase,
  deleteDatabase,
  initDatabase,
  installSahPoolVfsWithRetry,
  loadSqlite3,
} from "../src/loadSqlite3";
import {
  holdPersistentDatabaseLock,
  PERSISTENT_JOURNAL_SIZE_LIMIT_BYTES,
} from "../src/persistentLocking";
import { persistentSahPoolStorageForDbName } from "../src/sahPoolStorage";
import {
  closeAndRemovePool,
  type Database,
  installEncryptedPool,
  openEncrypted,
  readPoolFiles,
} from "./encryptedPool";
import {
  installOpfsMemoryShim,
  type OpfsAccessHandleCall,
  opfsInstrumentation,
  snapshotOpfsTree,
  uninstallOpfsMemoryShim,
} from "./opfsMemoryShim";

afterEach(() => {
  opfsInstrumentation.onCall = null;
  uninstallOpfsMemoryShim();
});

const KEY = "persistent-locking-key";
// The eight bytes that begin a rollback journal SQLite would replay.
const JOURNAL_MAGIC = [0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7];

function persistentOptions(dbName: string) {
  return {
    cipher: "chacha20" as const,
    dbName,
    key: KEY,
    persistence: "opfs-sahpool" as const,
  };
}

function uniqueDbName(label: string): string {
  return `/locking-${label}-${crypto.randomUUID()}.db`;
}

type CallCounts = Record<OpfsAccessHandleCall, number>;

function countCalls(run: () => void): CallCounts {
  const counts: CallCounts = {
    flush: 0,
    getSize: 0,
    read: 0,
    truncate: 0,
    write: 0,
  };
  opfsInstrumentation.onCall = (call) => {
    counts[call] += 1;
  };
  try {
    run();
  } finally {
    opfsInstrumentation.onCall = null;
  }
  return counts;
}

function seedTwoTables(db: Database): void {
  db.exec("CREATE TABLE a(id INTEGER PRIMARY KEY, v TEXT)");
  db.exec("CREATE TABLE b(id INTEGER PRIMARY KEY, v TEXT)");
  db.exec("INSERT INTO a(v) VALUES ('one'),('two'),('three')");
  db.exec("INSERT INTO b(v) VALUES ('four'),('five')");
}

function readBothTables(db: Database): unknown[] {
  return [
    db.selectValue("SELECT count(*) FROM a"),
    db.selectValue("SELECT v FROM b WHERE id = 2"),
    db.selectValue("SELECT a.v FROM a JOIN b ON b.id = a.id WHERE a.id = 1"),
    db.selectValue("SELECT max(id) FROM b"),
  ];
}

function journalIsHot(data: Uint8Array): boolean {
  return JOURNAL_MAGIC.every((byte, index) => data[index] === byte);
}

function errorMessage(run: () => void): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "";
}

test("a persistent connection holds its lock and bounds its journal; a memory one does neither", async () => {
  installOpfsMemoryShim();
  const persistent = await initDatabase(
    persistentOptions(uniqueDbName("mode")),
  );
  const memory = await initDatabase({
    cipher: "chacha20",
    dbName: `/locking-memory-${crypto.randomUUID()}.db`,
    key: KEY,
  });
  try {
    expect(persistent.selectValue("PRAGMA locking_mode")).toBe("exclusive");
    expect(Number(persistent.selectValue("PRAGMA journal_size_limit"))).toBe(
      PERSISTENT_JOURNAL_SIZE_LIMIT_BYTES,
    );
    expect(memory.selectValue("PRAGMA locking_mode")).toBe("normal");
  } finally {
    memory.close();
    await deleteDatabase(persistent);
  }
});

test("a connection that SQLite will not let hold its lock is refused", () => {
  const refusing = { selectValue: () => "normal" } as unknown as Database;
  expect(() => holdPersistentDatabaseLock(refusing)).toThrow(
    "exclusive locking mode",
  );
  const unbounded = {
    selectValue: (sql: string) =>
      sql.includes("locking_mode") ? "exclusive" : -1,
  } as unknown as Database;
  expect(() => holdPersistentDatabaseLock(unbounded)).toThrow(
    "journal size limit",
  );
});

test("a connection that fails to open releases its pool's access handles", async () => {
  installOpfsMemoryShim();
  const s = await loadSqlite3();
  const dbName = uniqueDbName("open-fails");
  const options = persistentOptions(dbName);
  // Make this SQLite answer the locking pragma as one that refused it would.
  const prototype = s.oo1.DB.prototype;
  const originalSelectValue: unknown = Reflect.get(prototype, "selectValue");
  Reflect.set(prototype, "selectValue", () => "normal");
  let failure = "";
  try {
    await initDatabase(options);
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    Reflect.set(prototype, "selectValue", originalSelectValue);
  }
  expect(failure).toContain("exclusive locking mode");

  // Another worker can take the directory at once: nothing holds its files.
  const { directory } = persistentSahPoolStorageForDbName(dbName);
  const other = await installSahPoolVfsWithRetry(s, {
    directory,
    totalBudgetMs: 0,
    vfsName: `other-worker-${crypto.randomUUID()}`,
  });
  await other.removeVfs();

  // And this worker opens the database again.
  const db = await initDatabase(options);
  try {
    expect(db.selectValue("PRAGMA locking_mode")).toBe("exclusive");
  } finally {
    await deleteDatabase(db);
  }
});

test("reads of cached pages touch no access handle once the lock is held", async () => {
  installOpfsMemoryShim();
  const s = await loadSqlite3();
  const held = await initDatabase(persistentOptions(uniqueDbName("reads")));
  // The same statements on a connection that locks per statement, to show
  // what the held lock saves and that the counter sees the calls.
  const perStatementName = uniqueDbName("reads-normal");
  const pool = await installEncryptedPool(s, perStatementName);
  const perStatement = openEncrypted(s, pool, perStatementName, KEY);
  try {
    seedTwoTables(held);
    seedTwoTables(perStatement);
    const expected = [3, "five", "one", 2];
    expect(readBothTables(held)).toEqual(expected);
    expect(readBothTables(perStatement)).toEqual(expected);

    const heldCalls = countCalls(() => {
      expect(readBothTables(held)).toEqual(expected);
    });
    expect(heldCalls).toEqual({
      flush: 0,
      getSize: 0,
      read: 0,
      truncate: 0,
      write: 0,
    });

    const perStatementCalls = countCalls(() => {
      expect(readBothTables(perStatement)).toEqual(expected);
    });
    // Four statements, each reading the first page twice and the file size
    // once before it trusts its cache.
    expect(perStatementCalls).toEqual({
      flush: 0,
      getSize: 4,
      read: 8,
      truncate: 0,
      write: 0,
    });
  } finally {
    await closeAndRemovePool(s, perStatement, pool);
    await deleteDatabase(held);
  }
});

test("a commit keeps the journal file instead of creating and deleting it", async () => {
  installOpfsMemoryShim();
  const s = await loadSqlite3();
  const held = await initDatabase(persistentOptions(uniqueDbName("commit")));
  const perStatementName = uniqueDbName("commit-normal");
  const pool = await installEncryptedPool(s, perStatementName);
  const perStatement = openEncrypted(s, pool, perStatementName, KEY);
  try {
    seedTwoTables(held);
    seedTwoTables(perStatement);
    const insert = "INSERT INTO a(v) VALUES ('another')";
    held.exec(insert);
    perStatement.exec(insert);

    const heldCalls = countCalls(() => held.exec(insert));
    const perStatementCalls = countCalls(() => perStatement.exec(insert));

    // Journal header check, one page journaled and written, journal synced
    // twice, database synced, journal header zeroed and synced. No pool-slot
    // header is rewritten and nothing is truncated.
    expect(heldCalls).toEqual({
      flush: 4,
      getSize: 1,
      read: 1,
      truncate: 0,
      write: 7,
    });
    // Per statement SQLite also reads the change counter and then the whole
    // first page, which SQLite3MC 2.8.0 fetches a second time before a write.
    // The pool names a slot for the journal, closes it, and clears the slot.
    expect(perStatementCalls).toEqual({
      flush: 6,
      getSize: 1,
      read: 4,
      truncate: 1,
      write: 14,
    });
  } finally {
    await closeAndRemovePool(s, perStatement, pool);
    await deleteDatabase(held);
  }
});

test("a second connection in the worker cannot change the file behind the holder", async () => {
  installOpfsMemoryShim();
  const s = await loadSqlite3();
  const dbName = uniqueDbName("second");
  const holder = await initDatabase(persistentOptions(dbName));
  const { vfsName } = persistentSahPoolStorageForDbName(dbName);
  const cipherVfsName = s.capi
    .sqlite3_js_vfs_list()
    .find((name) => name !== vfsName && name.includes(vfsName));
  if (!cipherVfsName) {
    throw new Error("The database's cipher VFS is not registered.");
  }
  let second: Database | null = null;
  try {
    holder.exec("CREATE TABLE t(x)");
    holder.exec("INSERT INTO t VALUES (1)");
    second = new s.oo1.DB(dbName, "c", cipherVfsName);
    second.exec("PRAGMA cipher='chacha20'");
    second.exec(`PRAGMA key='${KEY}'`);
    const intruder = second;

    // The holder has written, so it holds the exclusive lock: the second
    // connection can neither read nor write.
    expect(
      errorMessage(() => intruder.selectValue("SELECT count(*) FROM t")),
    ).toContain("locked");
    expect(
      errorMessage(() => intruder.exec("INSERT INTO t VALUES (2)")),
    ).toContain("locked");

    expect(holder.selectValue("SELECT count(*) FROM t")).toBe(1);
    holder.exec("INSERT INTO t VALUES (3)");
    expect(holder.selectValue("SELECT sum(x) FROM t")).toBe(4);
    expect(holder.selectValue("PRAGMA integrity_check")).toBe("ok");
  } finally {
    second?.close();
    await deleteDatabase(holder);
  }
});

test("a holder that has only read still blocks a second connection's commit", async () => {
  installOpfsMemoryShim();
  const s = await loadSqlite3();
  const dbName = uniqueDbName("second-reader");
  // Seed and close so the next holder's first access is a read.
  const seeded = await initDatabase(persistentOptions(dbName));
  seeded.exec("CREATE TABLE t(x)");
  seeded.exec("INSERT INTO t VALUES (1)");
  await closeDatabase(seeded);

  const holder = await initDatabase(persistentOptions(dbName));
  const { vfsName } = persistentSahPoolStorageForDbName(dbName);
  const cipherVfsName = s.capi
    .sqlite3_js_vfs_list()
    .find((name) => name !== vfsName && name.includes(vfsName));
  if (!cipherVfsName) {
    throw new Error("The database's cipher VFS is not registered.");
  }
  let second: Database | null = null;
  try {
    expect(holder.selectValue("SELECT count(*) FROM t")).toBe(1);
    second = new s.oo1.DB(dbName, "c", cipherVfsName);
    second.exec("PRAGMA cipher='chacha20'");
    second.exec(`PRAGMA key='${KEY}'`);
    const intruder = second;
    expect(
      errorMessage(() => intruder.exec("INSERT INTO t VALUES (2)")),
    ).toContain("locked");
    // The holder's cached pages are still the file's pages.
    expect(holder.selectValue("SELECT count(*) FROM t")).toBe(1);
    holder.exec("INSERT INTO t VALUES (3)");
    expect(holder.selectValue("SELECT sum(x) FROM t")).toBe(4);
  } finally {
    second?.close();
    await deleteDatabase(holder);
  }
});

test("the journal takes one pool slot while the connection is open and is never left replayable", async () => {
  const root = installOpfsMemoryShim();
  const dbName = uniqueDbName("journal");
  let db: Database | null = await initDatabase(persistentOptions(dbName));
  try {
    db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)");
    for (let i = 0; i < 40; i += 1) {
      db.exec({ bind: [`row-${i}`], sql: "INSERT INTO t(v) VALUES (?)" });
    }
    const open = readPoolFiles(snapshotOpfsTree(root), dbName);
    expect(open.map((file) => file.path)).toEqual([
      dbName,
      `${dbName}-journal`,
    ]);
    expect(journalIsHot(open[1]?.data ?? new Uint8Array())).toBe(false);

    // Closing the connection deletes the journal, freeing its slot.
    await closeDatabase(db);
    db = null;
    expect(
      readPoolFiles(snapshotOpfsTree(root), dbName).map((file) => file.path),
    ).toEqual([dbName]);

    db = await initDatabase(persistentOptions(dbName));
    expect(db.selectValue("SELECT count(*) FROM t")).toBe(40);
    db.exec("INSERT INTO t(v) VALUES ('after reopen')");
    expect(db.selectValue("PRAGMA integrity_check")).toBe("ok");
    expect(
      readPoolFiles(snapshotOpfsTree(root), dbName).map((file) => file.path),
    ).toEqual([dbName, `${dbName}-journal`]);

    await deleteDatabase(db);
    db = null;
    expect(readPoolFiles(snapshotOpfsTree(root), dbName)).toEqual([]);
  } finally {
    if (db) {
      await deleteDatabase(db);
    }
  }
});

test("a large transaction does not leave a large journal behind", async () => {
  const root = installOpfsMemoryShim();
  const dbName = uniqueDbName("journal-limit");
  const db = await initDatabase(persistentOptions(dbName));
  try {
    db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)");
    db.exec("BEGIN");
    for (let i = 0; i < 900; i += 1) {
      db.exec({ bind: ["a".repeat(3000)], sql: "INSERT INTO t(v) VALUES (?)" });
    }
    db.exec("COMMIT");

    let largest = 0;
    opfsInstrumentation.onFlush = () => {
      const journal = readPoolFiles(snapshotOpfsTree(root), dbName)[1];
      largest = Math.max(largest, journal?.data.length ?? 0);
    };
    // Rewrites every page, so the journal holds the whole table mid-way.
    db.exec("UPDATE t SET v = replace(v, 'a', 'b')");
    opfsInstrumentation.onFlush = null;
    expect(largest).toBeGreaterThan(2 * PERSISTENT_JOURNAL_SIZE_LIMIT_BYTES);

    const journal = readPoolFiles(snapshotOpfsTree(root), dbName)[1];
    expect(journal?.path).toBe(`${dbName}-journal`);
    expect(journal?.data.length).toBeLessThanOrEqual(
      PERSISTENT_JOURNAL_SIZE_LIMIT_BYTES,
    );
    expect(journalIsHot(journal?.data ?? new Uint8Array())).toBe(false);
    expect(db.selectValue("SELECT count(*) FROM t WHERE v LIKE 'b%'")).toBe(
      900,
    );
    expect(db.selectValue("PRAGMA integrity_check")).toBe("ok");
  } finally {
    opfsInstrumentation.onFlush = null;
    await deleteDatabase(db);
  }
});

test("the journal kept between transactions holds no plaintext", async () => {
  const root = installOpfsMemoryShim();
  const dbName = uniqueDbName("journal-plaintext");
  const first = "FIRST_PLAINTEXT_MARKER_MUST_NOT_REACH_OPFS";
  const second = "SECOND_PLAINTEXT_MARKER_MUST_NOT_REACH_OPFS";
  const db = await initDatabase(persistentOptions(dbName));
  try {
    db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)");
    db.exec({ bind: [first], sql: "INSERT INTO t(v) VALUES (?)" });
    // The page holding the first marker is journaled before it is rewritten.
    db.exec({ bind: [second], sql: "UPDATE t SET v = ? WHERE id = 1" });

    const files = readPoolFiles(snapshotOpfsTree(root), dbName);
    const journal = files[1];
    expect(journal?.path).toBe(`${dbName}-journal`);
    expect(journal?.data.length).toBeGreaterThan(4096);
    for (const file of files) {
      const text = new TextDecoder("latin1").decode(file.data);
      expect(text).not.toContain(first);
      expect(text).not.toContain(second);
    }
  } finally {
    await deleteDatabase(db);
  }
});
