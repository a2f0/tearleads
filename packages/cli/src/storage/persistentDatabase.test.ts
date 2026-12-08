import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openPersistentDatabase,
  StoreUnreadableError,
} from "./persistentDatabase";
import { acquireStoreLock, type StoreLock } from "./storageLock";

const KEY = new Uint8Array(32).fill(1);
const OTHER_KEY = new Uint8Array(32).fill(2);
const SECRET = "the quick brown fox keeps a secret";

const created: string[] = [];
const cleanups: (() => void)[] = [];

function storeDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "tearleads-cli-database-"));
  created.push(directory);
  return directory;
}

/** Opens the store in `directory` under a real lock, closed after the test. */
async function open(directory: string, key = KEY) {
  const lock = await acquireStoreLock(join(directory, "lock"));
  cleanups.push(() => lock.release());
  const database = await openPersistentDatabase({
    databaseFile: join(directory, "state.db"),
    key,
    lock,
  });
  let closed = false;
  const close = () => {
    if (!closed) database.close();
    closed = true;
    lock.release();
  };
  cleanups.push(close);
  const run = async (sql: string, bind?: (string | number)[]) =>
    (
      await database.client.exec({
        ...(bind === undefined ? {} : { bind }),
        rowMode: "object",
        sql,
      })
    ).rows;
  return { close, run };
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  for (const directory of created.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("rows persist, encrypted, in a private file", async () => {
  const directory = storeDirectory();
  const first = await open(directory);
  await first.run("CREATE TABLE notes (body TEXT NOT NULL)");
  await first.run("INSERT INTO notes (body) VALUES (?)", [SECRET]);
  first.close();

  const file = join(directory, "state.db");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(file).includes(SECRET)).toBe(false);
  expect(readFileSync(file).includes("CREATE TABLE")).toBe(false);
  expect(readdirSync(directory)).toEqual(["state.db"]);

  const second = await open(directory);
  expect(await second.run("SELECT body FROM notes")).toEqual([
    { body: SECRET },
  ]);
  // Opening brought the schema to this build's version.
  expect(
    await second.run("SELECT count(*) AS applied FROM local_schema_migrations"),
  ).toEqual([{ applied: expect.any(Number) }]);
});

test("a store is not readable under another key, and is left as it was", async () => {
  const directory = storeDirectory();
  const first = await open(directory);
  await first.run("CREATE TABLE notes (body TEXT NOT NULL)");
  first.close();
  const file = join(directory, "state.db");
  const before = readFileSync(file);

  const refused = open(directory, OTHER_KEY).catch((error: unknown) => error);
  expect(await refused).toBeInstanceOf(StoreUnreadableError);
  expect(await refused).toHaveProperty(
    "message",
    `The local data in ${file} cannot be read with this recovery key: the file is damaged, or was written with another key.`,
  );
  expect(readFileSync(file).equals(before)).toBe(true);
  expect(readdirSync(directory).sort()).toEqual(["lock", "state.db"]);
});

test("a damaged store is refused, not replaced", async () => {
  const directory = storeDirectory();
  const file = join(directory, "state.db");
  const damaged = Buffer.alloc(8192, "not a database ");
  writeFileSync(file, damaged);

  await expect(open(directory)).rejects.toBeInstanceOf(StoreUnreadableError);
  expect(readFileSync(file).equals(damaged)).toBe(true);
});

test("a store a newer build wrote is refused and left as it was", async () => {
  const directory = storeDirectory();
  const first = await open(directory);
  await first.run(
    "INSERT INTO local_schema_migrations (version, name, applied_at) SELECT max(version) + 1, 'from a newer build', 0 FROM local_schema_migrations",
  );
  first.close();
  const file = join(directory, "state.db");
  const before = readFileSync(file);

  await expect(open(directory)).rejects.toThrow(
    /^Local database schema version \d+ is newer than this app supports/u,
  );
  expect(readFileSync(file).equals(before)).toBe(true);
});

test("a command that lost its lock cannot read or write the store", async () => {
  const directory = storeDirectory();
  let held = true;
  const lock: StoreLock = {
    assertHeld() {
      if (!held) throw new Error("lost the lock");
    },
    release() {},
  };
  const database = await openPersistentDatabase({
    databaseFile: join(directory, "state.db"),
    key: KEY,
    lock,
  });
  cleanups.push(() => database.close());
  const run = (sql: string) => database.client.exec({ sql });
  await run("CREATE TABLE notes (body TEXT NOT NULL)");
  await run("INSERT INTO notes (body) VALUES ('kept')");

  held = false;
  const refused = run("INSERT INTO notes (body) VALUES ('lost')").catch(
    (error: unknown) => error,
  );
  expect(await refused).toBeInstanceOf(Error);
  expect(await refused).toHaveProperty("message", "lost the lock");
  // SQLite's own account of the failure travels with it.
  expect(await refused).toHaveProperty(
    "cause.message",
    expect.stringContaining("SQLITE_IOERR"),
  );
  await expect(run("SELECT * FROM notes")).rejects.toThrow("lost the lock");
  held = true;
  expect((await run("SELECT body FROM notes")).rows).toEqual([
    { body: "kept" },
  ]);
});

test("losing the lock mid-statement aborts the write inside SQLite", async () => {
  const directory = storeDirectory();
  let calls = 0;
  let failAt = Number.POSITIVE_INFINITY;
  const lock: StoreLock = {
    assertHeld() {
      calls += 1;
      if (calls >= failAt) throw new Error("lost the lock mid-write");
    },
    release() {},
  };
  const database = await openPersistentDatabase({
    databaseFile: join(directory, "state.db"),
    key: KEY,
    lock,
  });
  cleanups.push(() => database.close());
  const run = (sql: string) => database.client.exec({ sql });
  await run("CREATE TABLE notes (body TEXT NOT NULL)");
  await run("INSERT INTO notes (body) VALUES ('kept')");
  await run("PRAGMA cache_size=5");

  // Allow lock acquisition and journal creation, then drop the lock mid-statement
  // while dirty pages spill through `xWrite`.
  const before = calls;
  failAt = before + 5;
  const refused = run(
    "WITH RECURSIVE c(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM c WHERE v < 2000) INSERT INTO notes (body) SELECT 'row-' || v || hex(zeroblob(40)) FROM c",
  ).catch((error: unknown) => error);
  expect(await refused).toBeInstanceOf(Error);
  expect(await refused).toHaveProperty("message", "lost the lock mid-write");
  expect(await refused).toHaveProperty(
    "cause.message",
    expect.stringContaining("SQLITE_IOERR"),
  );
  expect(calls).toBeGreaterThan(before + 5);

  failAt = Number.POSITIVE_INFINITY;
  expect((await run("SELECT body FROM notes")).rows).toEqual([
    { body: "kept" },
  ]);
});

test("an error nobody collected is not blamed on a later statement", async () => {
  let held = true;
  const lock: StoreLock = {
    assertHeld() {
      if (!held) throw new Error("lost the lock");
    },
    release() {},
  };
  const first = await openPersistentDatabase({
    databaseFile: join(storeDirectory(), "state.db"),
    key: KEY,
    lock,
  });
  const second = await open(storeDirectory());
  await first.client.exec({ sql: "CREATE TABLE notes (body TEXT NOT NULL)" });
  await first.client.exec({ sql: "BEGIN" });
  await first.client.exec({ sql: "INSERT INTO notes (body) VALUES ('open')" });
  // Closing mid-transaction without the lock fails inside SQLite's rollback,
  // where no statement is waiting to report it.
  held = false;
  first.close();

  // The other store's next failure is its own.
  await expect(second.run("SELECT * FROM missing")).rejects.toThrow(
    "no such table: missing",
  );
});

test("closing a store twice leaves a later open of it alone", async () => {
  const directory = storeDirectory();
  const lock: StoreLock = { assertHeld() {}, release() {} };
  const options = { databaseFile: join(directory, "state.db"), key: KEY, lock };
  const first = await openPersistentDatabase(options);
  first.close();
  const second = await openPersistentDatabase(options);
  cleanups.push(() => second.close());

  first.close();
  // A write opens the journal, which only an admitted store may.
  await second.client.exec({ sql: "CREATE TABLE notes (body TEXT NOT NULL)" });
  expect(
    (await second.client.exec({ sql: "SELECT count(*) AS n FROM notes" })).rows,
  ).toEqual([{ n: 0 }]);
});

test("a link in place of the database is not followed", async () => {
  const directory = storeDirectory();
  const elsewhere = join(storeDirectory(), "elsewhere.db");
  symlinkSync(elsewhere, join(directory, "state.db"));

  // The file-system error arrives as itself, with SQLite's as its cause.
  await expect(open(directory)).rejects.toMatchObject({
    cause: expect.objectContaining({
      message: expect.stringContaining("SQLITE_CANTOPEN"),
    }),
    code: "ELOOP",
  });
  expect(existsSync(elsewhere)).toBe(false);
});

test("one process opens a store once", async () => {
  const directory = storeDirectory();
  await open(directory);
  const lock: StoreLock = { assertHeld() {}, release() {} };

  await expect(
    openPersistentDatabase({
      databaseFile: join(directory, "state.db"),
      key: KEY,
      lock,
    }),
  ).rejects.toThrow("is already open in this process.");
});

test("sorting and temporary tables leave nothing else on disk", async () => {
  const directory = storeDirectory();
  const { run } = await open(directory);
  await run("CREATE TABLE notes (body TEXT NOT NULL)");
  // Enough rows that a sort outgrows the page cache set below.
  await run(
    `WITH RECURSIVE counter(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM counter WHERE value < 20000)
     INSERT INTO notes (body) SELECT '${SECRET} ' || value || hex(zeroblob(50)) FROM counter`,
  );
  const unindexedSort =
    "SELECT count(*) AS sorted FROM (SELECT body FROM notes ORDER BY body || 'unindexed' DESC)";

  await run("PRAGMA cache_size=10");
  await run("CREATE TEMP TABLE scratch AS SELECT * FROM notes");
  expect(await run(unindexedSort)).toEqual([{ sorted: 20000 }]);
  await run("CREATE INDEX notes_body ON notes (body)");
  expect(readdirSync(directory).sort()).toEqual(["lock", "state.db"]);

  // Asked to use temporary files after all, SQLite is refused them: the
  // codec would leave their rows unencrypted.
  await run("PRAGMA temp_store=FILE");
  await expect(run(unindexedSort)).rejects.toThrow(
    "SQLite asked to open a temporary file, outside a store.",
  );
  expect(readdirSync(directory).sort()).toEqual(["lock", "state.db"]);
});

test("a command killed mid-write is rolled back on the next open", async () => {
  const directory = storeDirectory();
  const first = await open(directory);
  await first.run("CREATE TABLE notes (body TEXT NOT NULL)");
  await first.run("INSERT INTO notes (body) VALUES ('committed')");
  first.close();

  // The child fills the cache so pages reach the file, then dies before
  // committing, leaving a hot journal beside the database.
  const script = `
    import { openPersistentDatabase } from ${JSON.stringify(join(import.meta.dir, "persistentDatabase.ts"))};
    const { client } = await openPersistentDatabase({
      databaseFile: ${JSON.stringify(join(directory, "state.db"))},
      key: new Uint8Array(32).fill(1),
      lock: { assertHeld() {}, release() {} },
    });
    await client.exec({ sql: "PRAGMA cache_size=10" });
    await client.exec({ sql: "BEGIN" });
    await client.exec({ sql: "DELETE FROM notes" });
    for (let index = 0; index < 5000; index++) {
      await client.exec({
        sql: "INSERT INTO notes (body) VALUES (?)",
        bind: ["${SECRET} " + index + " " + "x".repeat(200)],
      });
    }
    process.kill(process.pid, "SIGKILL");
  `;
  const child = Bun.spawn([process.execPath, "-e", script], {
    stderr: "ignore",
    stdout: "ignore",
  });
  expect(await child.exited).not.toBe(0);
  expect(readdirSync(directory).sort()).toEqual([
    "state.db",
    "state.db-journal",
  ]);
  for (const name of readdirSync(directory)) {
    expect(readFileSync(join(directory, name)).includes(SECRET)).toBe(false);
  }

  const second = await open(directory);
  expect(await second.run("SELECT body FROM notes")).toEqual([
    { body: "committed" },
  ]);
  expect(await second.run("PRAGMA integrity_check")).toEqual([
    { integrity_check: "ok" },
  ]);
  expect(readdirSync(directory).sort()).toEqual(["lock", "state.db"]);
});
