import { afterEach, expect, spyOn, test } from "bun:test";
import {
  closeDatabase,
  deleteDatabase,
  initDatabase,
  loadSqlite3,
} from "../src/loadSqlite3";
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

// This is the first test because SQLite loads once in a file. The real one logs
// when it cannot install one of its VFSes. It looks for options in the address
// of the page, which Bun does not have.
test("loading SQLite in a page without its OPFS VFSes logs nothing", async () => {
  const hadLocation = Reflect.has(globalThis, "location");
  const location: unknown = Reflect.get(globalThis, "location");
  const logs = [spyOn(console, "warn"), spyOn(console, "error")];
  for (const log of logs) log.mockImplementation(() => undefined);
  Reflect.set(globalThis, "location", new URL("https://app.example.com/"));
  try {
    await loadSqlite3();
    expect(logs.flatMap((log) => log.mock.calls)).toEqual([]);
    expect(Reflect.has(globalThis, "sqlite3ApiConfig")).toBe(false);
  } finally {
    for (const log of logs) log.mockRestore();
    if (hadLocation) Reflect.set(globalThis, "location", location);
    else Reflect.deleteProperty(globalThis, "location");
  }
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
