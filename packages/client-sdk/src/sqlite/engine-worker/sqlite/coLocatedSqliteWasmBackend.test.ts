import { describe, expect, spyOn, test } from "bun:test";
import { isStorageFullError as isCoreStorageFullError } from "@tearleads/core/engine-wasm";
import {
  closeDatabase,
  deleteDatabase,
  initDatabase,
} from "@tearleads/sqlite-worker/load-sqlite3";
import { recordSqliteVfsErrorFromArgs } from "@tearleads/sqlite-worker/vfs-error";
import { isStorageFullError } from "../../../data/sqlite/availability/storageFull";
import { createSqliteWasmCoLocatedBackend } from "./coLocatedSqliteWasmBackend";

function createIoError(): Error {
  return Object.assign(new Error("SQLITE_IOERR: disk I/O error"), {
    name: "SQLite3Error",
    resultCode: 10,
  });
}

describe("coLocatedSqliteWasmBackend VFS quota error capture", () => {
  test("attaches opfs-sahpool xWrite QuotaExceededError as cause on SQLITE_IOERR", async () => {
    const quota = new DOMException(
      "Origin quota exceeded",
      "QuotaExceededError",
    );
    let failWithQuota = true;
    const backend = createSqliteWasmCoLocatedBackend({
      closeDatabase,
      deleteDatabase,
      async initDatabase(options) {
        const realDb = await initDatabase(options);
        const origPrepare = realDb.prepare.bind(realDb);
        spyOn(realDb, "exec").mockImplementation(() => {
          if (failWithQuota) {
            recordSqliteVfsErrorFromArgs([quota]);
          }
          throw createIoError();
        });
        spyOn(realDb, "prepare").mockImplementation((sql) => {
          const stmt = origPrepare(sql);
          spyOn(stmt, "step").mockImplementation(() => {
            if (failWithQuota) {
              recordSqliteVfsErrorFromArgs([quota]);
            }
            throw createIoError();
          });
          return stmt;
        });
        return realDb;
      },
    });

    const db = await backend.open({
      cipher: "chacha20",
      dbName: "quota-capture-test",
      key: "07".repeat(32),
      persistence: "memory",
      scopeKey: "quota-capture-test",
    });

    let execError: unknown;
    try {
      db.exec("CREATE TABLE docs (id INTEGER)");
    } catch (error: unknown) {
      execError = error;
    }
    expect(execError).toBeInstanceOf(Error);
    expect(execError instanceof Error ? execError.cause : undefined).toBe(
      quota,
    );
    expect(isCoreStorageFullError(execError)).toBe(true);
    expect(isStorageFullError(execError)).toBe(true);

    const prepared = db.prepare?.("SELECT 1");
    expect(prepared).toBeDefined();
    let stepError: unknown;
    try {
      prepared?.step();
    } catch (error: unknown) {
      stepError = error;
    } finally {
      prepared?.finalize();
    }
    expect(stepError instanceof Error ? stepError.cause : undefined).toBe(
      quota,
    );
    expect(isStorageFullError(stepError)).toBe(true);

    // A later unrelated SQLITE_IOERR must not inherit the prior QuotaExceededError.
    failWithQuota = false;
    let plainIoError: unknown;
    try {
      db.exec("CREATE TABLE docs2 (id INTEGER)");
    } catch (error: unknown) {
      plainIoError = error;
    }
    expect(
      plainIoError instanceof Error ? plainIoError.cause : undefined,
    ).toBeUndefined();
    expect(isCoreStorageFullError(plainIoError)).toBe(false);
    expect(isStorageFullError(plainIoError)).toBe(false);

    await backend.close(db);
  });
});
