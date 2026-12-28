import { describe, expect, test } from "bun:test";
import { ErrorCode, TearleadsCoreError } from "@tearleads/core";
import { DatabaseUnavailableError } from "./databaseUnavailable";
import { isStorageFullError } from "./storageFull";

describe("isStorageFullError", () => {
  test("recognizes browser quota, SQLite, OS, core RPC, worker, and sync-lane storage-full errors", () => {
    const quota = new DOMException(
      "Origin quota exceeded",
      "QuotaExceededError",
    );
    const coreRpc = new TearleadsCoreError(
      ErrorCode.RESOURCE_EXHAUSTED,
      "[storage_full] storage full: SQLITE_FULL: database or disk is full",
    );
    const workerWrapped = new Error(
      "[RESOURCE_EXHAUSTED] [storage_full] storage full: ENOSPC",
      { cause: coreRpc },
    );
    const workerStringOnly = new Error(
      "[RESOURCE_EXHAUSTED] [storage_full] storage full: ENOSPC",
    );
    const nestedIo = new Error("SQLITE_IOERR: disk I/O error", {
      cause: quota,
    });

    expect(isStorageFullError(quota)).toBe(true);
    expect(
      isStorageFullError(
        new DOMException("Quota reached", "NS_ERROR_DOM_QUOTA_REACHED"),
      ),
    ).toBe(true);
    expect(isStorageFullError(coreRpc)).toBe(true);
    expect(isStorageFullError(workerWrapped)).toBe(true);
    expect(isStorageFullError(workerStringOnly)).toBe(true);
    expect(isStorageFullError(nestedIo)).toBe(true);
    expect(isStorageFullError({ code: "ENOSPC" })).toBe(true);
    expect(isStorageFullError({ code: "EDQUOT" })).toBe(true);
    expect(isStorageFullError({ errorCode: "storage_full" })).toBe(true);
    expect(isStorageFullError({ kind: "storage_full" })).toBe(true);
    expect(
      isStorageFullError("storage full: SQLITE_FULL: database or disk is full"),
    ).toBe(true);
    expect(isStorageFullError("[storage_full] out of space")).toBe(true);
    expect(
      isStorageFullError("QuotaExceededError: storage quota exceeded"),
    ).toBe(true);
    expect(isStorageFullError("ENOSPC: no space left on device")).toBe(true);
    expect(isStorageFullError("database or disk is full")).toBe(true);
    expect(
      isStorageFullError(
        "savepoint rollback failed (storage full: SQLITE_IOERR) after error: write aborted",
      ),
    ).toBe(true);
    expect(isStorageFullError({ code: 1014, name: "DOMException" })).toBe(true);
  });

  test("rejects unrelated RESOURCE_EXHAUSTED, I/O, permission, unavailable, and cyclic values", () => {
    const backupLimit = new TearleadsCoreError(
      ErrorCode.RESOURCE_EXHAUSTED,
      "[backup_session_limit] too many active backup sessions",
    );
    const vfsTooLarge = new TearleadsCoreError(
      ErrorCode.RESOURCE_EXHAUSTED,
      "file exceeds VFS size limit",
    );
    const eacces = Object.assign(new Error("EACCES: permission denied"), {
      code: "EACCES",
      errno: 13,
    });
    const cyclic: { cause?: unknown; message: string } = {
      message: "ordinary failure",
    };
    cyclic.cause = cyclic;

    expect(isStorageFullError(backupLimit)).toBe(false);
    expect(isStorageFullError(vfsTooLarge)).toBe(false);
    expect(isStorageFullError(eacces)).toBe(false);
    expect(isStorageFullError(new DatabaseUnavailableError("db closed"))).toBe(
      false,
    );
    expect(isStorageFullError(new Error("SQLITE_IOERR: disk I/O error"))).toBe(
      false,
    );
    expect(isStorageFullError(cyclic)).toBe(false);
    expect(isStorageFullError(null)).toBe(false);
    expect(isStorageFullError(undefined)).toBe(false);
    expect(isStorageFullError(42)).toBe(false);
    expect(isStorageFullError("ordinary sync failure")).toBe(false);
    expect(
      isStorageFullError("[backup_session_limit] too many backup sessions"),
    ).toBe(false);
  });
});
