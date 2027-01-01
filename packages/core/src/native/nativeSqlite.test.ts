import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NativeSqliteError,
  openNativeMemoryDatabase,
  openNativePersistentDatabase,
} from "../native";

const KEY = new Uint8Array(32).fill(3);
const OTHER_KEY = new Uint8Array(32).fill(4);
const SECRET = "native sqlite secret payload";

const createdDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tearleads-core-native-sqlite-"));
  createdDirs.push(dir);
  return dir;
}

function captureNativeSqliteError(run: () => void): NativeSqliteError {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(NativeSqliteError);
  return caught as NativeSqliteError;
}

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

describe("@tearleads/core/native SQLite", () => {
  test("in-memory database supports positional/named binds, FTS5, row modes, and idempotent close", () => {
    const db = openNativeMemoryDatabase();
    try {
      expect(db.exec({ sql: "SELECT 1 AS one" }).rows).toEqual([{ one: 1 }]);
      expect(
        db.exec({
          sql: "SELECT ? AS a, ? AS b",
          bind: ["hello", 7],
          rowMode: "array",
        }).rows,
      ).toEqual([["hello", 7]]);
      expect(
        db.exec({
          sql: "SELECT :k AS k, $n AS n",
          bind: { k: "v", n: 42 },
          rowMode: "object",
        }).rows,
      ).toEqual([{ k: "v", n: 42 }]);

      db.exec({
        sql: `
          CREATE VIRTUAL TABLE notes_fts USING fts5(title, body);
          INSERT INTO notes_fts (title, body) VALUES ('t1', 'fast native search');
        `,
      });
      expect(
        db.exec({
          sql: "SELECT title FROM notes_fts WHERE notes_fts MATCH ?",
          bind: ["native"],
          rowMode: "object",
        }).rows,
      ).toEqual([{ title: "t1" }]);

      expect(() =>
        db.exec({
          sql: "SELECT :k AS k",
          bind: { wrong: "v" },
          rowMode: "object",
        }),
      ).toThrow(/Unknown SQL bind parameter/u);

      expect(() =>
        db.exec({ sql: "SELECT zeroblob(4)", rowMode: "array" }),
      ).toThrow(/BLOB result columns are not supported/u);

      expect(() =>
        db.exec({ sql: "SELECT 9007199254740992", rowMode: "array" }),
      ).toThrow(/MAX_SAFE_INTEGER/u);

      expect(() =>
        db.exec({ sql: "SELECT ? AS n", bind: [Number.NaN] }),
      ).toThrow(/finite numbers/u);

      expect(() =>
        db.exec({
          sql: "SELECT :n AS n",
          bind: { n: Number.POSITIVE_INFINITY },
        }),
      ).toThrow(/finite numbers/u);
    } finally {
      db.close();
      db.close();
    }

    expect(() => db.exec({ sql: "SELECT 1" })).toThrow(NativeSqliteError);
  });

  test("persistent database uses ChaCha20 with page_size 8192, mode 0600, and rejects wrong key", () => {
    const dir = tempDir();
    const dbFile = join(dir, "state.db");
    // Use a subarray view to verify offset handling and non-mutation.
    const backing = new Uint8Array(40).fill(9);
    backing.set(KEY, 4);
    const keyView = backing.subarray(4, 36);

    const first = openNativePersistentDatabase(dbFile, keyView);
    try {
      expect(keyView).toEqual(KEY);
      expect(
        first.exec({ sql: "PRAGMA page_size", rowMode: "array" }).rows,
      ).toEqual([[8192]]);
      first.exec({ sql: "CREATE TABLE notes (body TEXT NOT NULL)" });
      first.exec({
        sql: "INSERT INTO notes (body) VALUES (?)",
        bind: [SECRET],
      });
    } finally {
      first.close();
    }

    const raw = readFileSync(dbFile);
    expect(statSync(dbFile).mode & 0o777).toBe(0o600);
    expect(raw.includes(SECRET)).toBe(false);

    const wrongKeyError = captureNativeSqliteError(() => {
      openNativePersistentDatabase(dbFile, OTHER_KEY);
    });
    expect(wrongKeyError.kind).toBe("notadb");
    expect(readFileSync(dbFile).equals(raw)).toBe(true);

    const reopened = openNativePersistentDatabase(dbFile, KEY);
    try {
      expect(reopened.exec({ sql: "SELECT body FROM notes" }).rows).toEqual([
        { body: SECRET },
      ]);
    } finally {
      reopened.close();
    }
  });

  test("persistent database refuses symlinks and unencrypted temp files", () => {
    const dir = tempDir();
    const target = join(dir, "target.db");
    const link = join(dir, "link.db");
    symlinkSync(target, link);

    const symlinkError = captureNativeSqliteError(() => {
      openNativePersistentDatabase(link, KEY);
    });
    expect(symlinkError).toMatchObject({
      code: "ELOOP",
      kind: "eloop",
      cause: expect.objectContaining({
        message: expect.stringContaining("SQLITE_CANTOPEN"),
      }),
    });
    expect(existsSync(target)).toBe(false);

    const dbFile = join(dir, "state.db");
    const db = openNativePersistentDatabase(dbFile, KEY);
    try {
      db.exec({ sql: "CREATE TABLE notes (body TEXT NOT NULL)" });
      db.exec({
        sql: "WITH RECURSIVE c(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM c WHERE v < 20000) INSERT INTO notes (body) SELECT 'row-' || v || hex(zeroblob(50)) FROM c",
      });
      db.exec({ sql: "PRAGMA cache_size=10" });
      db.exec({ sql: "PRAGMA temp_store=FILE" });

      const tempError = captureNativeSqliteError(() => {
        db.exec({
          sql: "SELECT count(*) FROM (SELECT body FROM notes ORDER BY body || 'x' DESC)",
        });
      });
      expect(tempError).toMatchObject({
        kind: "temp_file",
        message: "SQLite asked to open a temporary file, outside a store.",
      });
    } finally {
      db.close();
    }
  });

  test("classifies SQLITE_FULL from PRAGMA max_page_count as storage_full", () => {
    const db = openNativeMemoryDatabase();
    try {
      db.exec({
        sql: "CREATE TABLE fill (id INTEGER PRIMARY KEY, payload BLOB NOT NULL)",
      });
      db.exec({ sql: "PRAGMA max_page_count = 4" });
      const fullError = captureNativeSqliteError(() => {
        db.exec({
          sql: "INSERT INTO fill (id, payload) VALUES (1, zeroblob(65536))",
        });
      });
      expect(fullError).toMatchObject({
        code: "SQLITE_FULL",
        kind: "storage_full",
        sqliteMessage: expect.stringMatching(/^SQLITE_FULL:/),
      });
    } finally {
      db.close();
    }
  });

  test("each refused write throws the error its guard threw for it", () => {
    let refusal: Error | undefined;
    const db = openNativePersistentDatabase(
      join(tempDir(), "guarded.db"),
      KEY,
      {
        assertWritable: () => {
          if (refusal) throw refusal;
        },
      },
    );
    const insert = () =>
      db.exec({ sql: "INSERT INTO guarded (value) VALUES ('x')" });
    try {
      db.exec({ sql: "CREATE TABLE guarded (value TEXT)" });
      for (const message of ["lock lost", "lock lost again"]) {
        refusal = new Error(message);
        expect(insert).toThrow(refusal);
        expect(refusal.cause).toBeInstanceOf(Error);
      }
      refusal = undefined;
      insert();
      expect(db.exec({ sql: "SELECT value FROM guarded" }).rows).toEqual([
        { value: "x" },
      ]);
    } finally {
      db.close();
    }
  });
});
