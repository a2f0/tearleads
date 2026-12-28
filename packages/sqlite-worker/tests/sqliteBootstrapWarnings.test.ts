import { expect, test } from "bun:test";
import {
  AUTO_OPFS_VFS_WARNING,
  isIgnorableAutoOpfsVfsWarning,
} from "../src/sqliteBootstrapWarnings";
import {
  clearLastSqliteVfsError,
  recordSqliteVfsErrorFromArgs,
  takeLastSqliteVfsError,
} from "../src/sqliteVfsError";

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
