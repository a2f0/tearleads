import { afterEach, expect, spyOn, test } from "bun:test";
import {
  closeDatabase,
  deleteDatabase,
  initDatabase,
} from "../src/loadSqlite3";
import {
  AUTO_OPFS_VFS_WARNING,
  isIgnorableAutoOpfsVfsWarning,
} from "../src/sqliteBootstrapWarnings";
import {
  clearLastSqliteVfsError,
  recordSqliteVfsErrorFromArgs,
  takeLastSqliteVfsError,
} from "../src/sqliteVfsError";
import {
  installOpfsMemoryShim,
  opfsInstrumentation,
  uninstallOpfsMemoryShim,
} from "./opfsMemoryShim";

afterEach(() => {
  opfsInstrumentation.onCall = null;
  clearLastSqliteVfsError();
  uninstallOpfsMemoryShim();
});

test("recognizes benign auto OPFS VFS bootstrap warnings", () => {
  expect(
    isIgnorableAutoOpfsVfsWarning([
      AUTO_OPFS_VFS_WARNING,
      "Cannot install OPFS: Missing SharedArrayBuffer and/or Atomics.",
    ]),
  ).toBe(true);
  expect(
    isIgnorableAutoOpfsVfsWarning([
      AUTO_OPFS_VFS_WARNING,
      new Error(
        "Cannot install OPFS: Missing SharedArrayBuffer and/or Atomics.",
      ),
    ]),
  ).toBe(true);
  expect(
    isIgnorableAutoOpfsVfsWarning([
      `${AUTO_OPFS_VFS_WARNING} Cannot install OPFS: Missing SharedArrayBuffer and/or Atomics.`,
    ]),
  ).toBe(true);
  expect(
    isIgnorableAutoOpfsVfsWarning([
      AUTO_OPFS_VFS_WARNING,
      "The OPFS sqlite3_vfs cannot run in the main thread.",
    ]),
  ).toBe(true);
});

test("keeps non-benign OPFS VFS bootstrap warnings", () => {
  expect(
    isIgnorableAutoOpfsVfsWarning([
      AUTO_OPFS_VFS_WARNING,
      "Cannot install OPFS: sqlite3.wasm failed to load.",
    ]),
  ).toBe(false);
  expect(
    isIgnorableAutoOpfsVfsWarning([
      "Cannot install OPFS: Missing SharedArrayBuffer and/or Atomics.",
    ]),
  ).toBe(false);
});

test("keeps arbitrary warning values without throwing", () => {
  const nullPrototypeValue = Object.create(null);
  const throwingToStringValue = {
    toString() {
      throw new Error("string conversion failed");
    },
  };

  expect(isIgnorableAutoOpfsVfsWarning([nullPrototypeValue])).toBe(false);
  expect(isIgnorableAutoOpfsVfsWarning([throwingToStringValue])).toBe(false);
});

test("captures synchronous VFS QuotaExceededError and preserves it across follow-up rollback logs", () => {
  clearLastSqliteVfsError();
  const quotaErr = new DOMException(
    "Storage quota exceeded",
    "QuotaExceededError",
  );
  recordSqliteVfsErrorFromArgs(["opfs-sahpool:", quotaErr]);
  // Follow-up rollback/cleanup log noise must not overwrite the quota error.
  recordSqliteVfsErrorFromArgs([new Error("SQLITE_IOERR during rollback")]);
  expect(takeLastSqliteVfsError()).toBe(quotaErr);
  expect(takeLastSqliteVfsError()).toBeUndefined();

  recordSqliteVfsErrorFromArgs([new Error("ordinary io error")]);
  clearLastSqliteVfsError();
  expect(takeLastSqliteVfsError()).toBeUndefined();
});

test("captures QuotaExceededError through sqlite3.config.error when OPFS SAHPool xWrite fails", async () => {
  installOpfsMemoryShim();
  const db = await initDatabase({
    cipher: "chacha20",
    dbName: `/vfs-quota-${crypto.randomUUID()}.db`,
    key: "vfs-quota-test-key",
    persistence: "opfs-sahpool",
  });

  const quotaErr = new DOMException(
    "Origin storage quota exceeded",
    "QuotaExceededError",
  );
  const errorSpy = spyOn(console, "error").mockImplementation(() => undefined);

  try {
    db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT)");
    clearLastSqliteVfsError();

    opfsInstrumentation.onCall = (call) => {
      if (call === "write") {
        throw quotaErr;
      }
    };

    let thrown: unknown;
    try {
      db.exec("INSERT INTO items (body) VALUES (?)", {
        bind: ["x".repeat(8192)],
      });
    } catch (error: unknown) {
      thrown = error;
    } finally {
      opfsInstrumentation.onCall = null;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect(takeLastSqliteVfsError()).toBe(quotaErr);
    expect(errorSpy).toHaveBeenCalled();
  } finally {
    errorSpy.mockRestore();
    opfsInstrumentation.onCall = null;
    await closeDatabase(db);
    await deleteDatabase(db);
  }
});
