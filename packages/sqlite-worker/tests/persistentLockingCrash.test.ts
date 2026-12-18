// A worker that dies while it holds the file lock for its connection's
// lifetime: its page is closed, its tab crashes, or another tab takes over
// after the browser kills it. The next worker must find every finished
// transaction and none of an unfinished one, also when only one of the two
// workers held its lock (a tab may still run an older bundle).
import { afterEach, expect, test } from "bun:test";
import type { Sqlite3Static } from "@tearleads/sqlite-instance";
import { loadSqlite3 } from "../src/loadSqlite3";
import { holdPersistentDatabaseLock } from "../src/persistentLocking";
import {
  closeAndRemovePool,
  type Database,
  installEncryptedPool,
  openEncrypted,
} from "./encryptedPool";
import {
  installOpfsMemoryShim,
  mountOpfsSnapshot,
  type OpfsTreeSnapshot,
  opfsInstrumentation,
  snapshotOpfsTree,
  uninstallOpfsMemoryShim,
} from "./opfsMemoryShim";

afterEach(() => {
  opfsInstrumentation.onCall = null;
  uninstallOpfsMemoryShim();
});

const KEY = "persistent-locking-crash-key";
const PAYLOAD = "p".repeat(2500);

type LockingMode = "held" | "per-statement";

function open(
  s: Sqlite3Static,
  pool: Awaited<ReturnType<typeof installEncryptedPool>>,
  dbName: string,
  mode: LockingMode,
): Database {
  const db = openEncrypted(s, pool, dbName, KEY);
  if (mode === "held") {
    holdPersistentDatabaseLock(db);
  }
  return db;
}

/**
 * Transaction `n` inserts row `n`, appends a mark to every earlier row (so
 * their pages are journaled), and records `n` as the progress. After it
 * commits, row `id` therefore carries exactly `n - id` marks.
 */
function runTransaction(db: Database, n: number): void {
  db.exec("BEGIN");
  db.exec({ bind: [n, PAYLOAD], sql: "INSERT INTO t(id, v) VALUES (?, ?)" });
  db.exec({ bind: [n], sql: "UPDATE t SET v = v || '+' WHERE id < ?" });
  db.exec({ bind: [n], sql: "UPDATE progress SET n = ?" });
  db.exec("COMMIT");
}

/** The transactions the database shows, after checking none is partial. */
function committedTransactions(db: Database): number {
  expect(db.selectValue("PRAGMA integrity_check")).toBe("ok");
  const n = Number(db.selectValue("SELECT n FROM progress"));
  expect(db.selectValue("SELECT count(*) FROM t")).toBe(n);
  expect(
    db.selectValue("SELECT count(*) FROM t WHERE length(v) <> ?1 + (?2 - id)", [
      PAYLOAD.length,
      n,
    ]),
  ).toBe(0);
  return n;
}

async function everyCrashPointRecovers(
  writerMode: LockingMode,
  readerMode: LockingMode,
  transactions: number,
): Promise<void> {
  const root = installOpfsMemoryShim();
  const s = await loadSqlite3();
  const dbName = `/crash-${writerMode}-${readerMode}-${crypto.randomUUID()}.db`;

  // A worker can die between any two access-handle calls, and the next
  // worker finds what was written by then. Snapshot `i` is the storage just
  // before the writer's call `i` that changes or flushes a file.
  const crashPoints: OpfsTreeSnapshot[] = [];
  const finishedAt: number[] = [];
  let recording = false;
  opfsInstrumentation.onCall = (call) => {
    if (recording && call !== "read" && call !== "getSize") {
      crashPoints.push(snapshotOpfsTree(root));
    }
  };

  const pool = await installEncryptedPool(s, dbName);
  let writer: Database | null = null;
  try {
    writer = open(s, pool, dbName, writerMode);
    writer.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)");
    writer.exec("CREATE TABLE progress(n INTEGER NOT NULL)");
    writer.exec("INSERT INTO progress VALUES (0)");
    recording = true;
    for (let n = 1; n <= transactions; n += 1) {
      runTransaction(writer, n);
      finishedAt.push(crashPoints.length);
    }
    recording = false;
    opfsInstrumentation.onCall = null;
    // The writer is still open: every snapshot is of a worker that vanished.
    crashPoints.push(snapshotOpfsTree(root));
    expect(crashPoints.length).toBeGreaterThan(transactions * 10);
    await recoverFromEach(s, dbName, readerMode, crashPoints, finishedAt);
  } finally {
    opfsInstrumentation.onCall = null;
    await closeAndRemovePool(s, writer, pool);
  }
}

async function recoverFromEach(
  s: Sqlite3Static,
  dbName: string,
  readerMode: LockingMode,
  crashPoints: readonly OpfsTreeSnapshot[],
  finishedAt: readonly number[],
): Promise<void> {
  for (const [index, snapshot] of crashPoints.entries()) {
    mountOpfsSnapshot(snapshot);
    const probePool = await installEncryptedPool(
      s,
      dbName,
      `crash-probe-${crypto.randomUUID()}`,
    );
    let reader: Database | null = null;
    try {
      reader = open(s, probePool, dbName, readerMode);
      const shown = committedTransactions(reader);
      // A transaction whose COMMIT returned before this point is durable.
      const finished = finishedAt.filter((at) => at <= index).length;
      expect(shown).toBeGreaterThanOrEqual(finished);
      expect(shown).toBeLessThanOrEqual(finished + 1);

      // The recovered database takes the next transaction and keeps it.
      runTransaction(reader, shown + 1);
      expect(committedTransactions(reader)).toBe(shown + 1);
    } finally {
      await closeAndRemovePool(s, reader, probePool);
    }
  }
}

test("a worker holding its lock dies mid-write; the next lock holder recovers", async () => {
  await everyCrashPointRecovers("held", "held", 5);
}, 30_000);

test("a worker holding its lock dies mid-write; a per-statement worker recovers", async () => {
  await everyCrashPointRecovers("held", "per-statement", 3);
}, 30_000);

test("a per-statement worker dies mid-write; a lock holder recovers", async () => {
  await everyCrashPointRecovers("per-statement", "held", 3);
}, 30_000);
