import type { Sqlite3Static } from "@tearleads/sqlite-instance";
import { runWithBunFetchLock } from "./bunFetchLock";
import { createCipherVfs, destroyCipherVfs } from "./cipherVfs";
import { holdPersistentDatabaseLock } from "./persistentLocking";
import {
  SAHPOOL_STEP_HANG_TIMEOUT_MS,
  SahPoolStepTimeoutError,
  withSahPoolStepHangTimeout,
} from "./sahPoolHangTimeout";
import {
  persistentSahPoolStorageForDbName,
  SAHPOOL_DIRECTORY_ROOT,
  SAHPOOL_VFS_NAME_PREFIX,
} from "./sahPoolStorage";
import { loadSqlite3WithFilteredWarnings } from "./sqliteBootstrapWarnings";
import type {
  DatabasePersistenceMode,
  DatabaseWorkerInitOptions,
} from "./types";

type SAHPoolUtil = Awaited<ReturnType<Sqlite3Static["installOpfsSAHPoolVfs"]>>;

/**
 * The pool reserves one access handle per file it manages, including journal and
 * temp files, and across the few databases a session may open (bootstrap +
 * per-identity). Reserve enough headroom that opening a new identity database
 * never fails for lack of a slot.
 */
const SAHPOOL_MINIMUM_CAPACITY = 12;

/**
 * Bounded retry for installing the SAHPool VFS when its OPFS sync access handles
 * are still held by a *previous* worker that has not finished releasing them.
 *
 * SAHPool takes exclusive `createSyncAccessHandle` locks on its OPFS files. On a
 * reload (or a second tab on the same origin) the old page's worker is torn down
 * — gracefully via the `close` path when we get the chance, but on a hard reload
 * the browser discards the old page before our teardown can run, and then only
 * releases its OPFS handles once the unloaded page is fully reclaimed. A new
 * worker that calls `installOpfsSAHPoolVfs` in that window loses the race and the
 * install throws a `NoModificationAllowedError` ("Access Handles cannot be
 * created if there is another open Access Handle...").
 *
 * Measured against the dev server, the old page's handles usually free within a
 * second or two of a reload, so we retry on a short wall-clock budget with capped
 * exponential backoff: quick early retries catch the common fast release, the
 * backoff cap keeps us from hammering `installOpfsSAHPoolVfs` (each failed attempt
 * logs one error per pool file), and the modest total window keeps a single boot
 * attempt from stalling for long. The provider re-attempts identity-database boot
 * a few times on `error` (see useEnsureDatabaseForIdentity), which is the outer
 * backstop for the rarer case where the handles take longer to release — each of
 * those attempts spawns a fresh worker that runs this retry again.
 *
 * This deliberately retries ONLY the lock-contention signature. A genuinely
 * unavailable backend — no OPFS, or `sqlite3.wasm` missing on an offline reload
 * with no service-worker cache — must still fail fast so the app surfaces its
 * boot-error UI (Explorer's Retry surface keys off `status: "error"`); we never
 * want to spin retrying an error that will never clear.
 */
const SAHPOOL_INSTALL_TOTAL_BUDGET_MS = 3_000;
const SAHPOOL_INSTALL_INITIAL_DELAY_MS = 150;
const SAHPOOL_INSTALL_MAX_DELAY_MS = 600;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Whether an install failure is the transient "the previous worker still holds
 * the OPFS access handles" race (vs. a permanent, fail-fast failure).
 *
 * The browser surfaces it as a DOMException named `NoModificationAllowedError`;
 * we also match the message text because the SAHPool installer may rethrow it as
 * a plain `Error` (losing the name) while preserving the message. Matching both
 * keeps this robust to how the error is wrapped without retrying unrelated
 * failures.
 */
export function isAccessHandleContentionError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }

  const name = Reflect.get(error, "name");
  if (name === "NoModificationAllowedError") {
    return true;
  }

  const message = Reflect.get(error, "message");
  return (
    typeof message === "string" &&
    message.includes("Access Handles cannot be created")
  );
}

interface PersistentVfs {
  readonly poolUtil: SAHPoolUtil;
  /**
   * Name of the cipher-capable VFS that databases must be opened against — the
   * multiple-ciphers wrapper around the SAHPool VFS. Opening against the bare
   * SAHPool VFS would reject `PRAGMA key=`.
   */
  readonly cipherVfsName: string;
  readonly destroyCipherWrapper: () => void;
}

interface PersistentVfsEntry {
  readonly installation: Promise<PersistentVfs>;
  resume: Promise<PersistentVfs> | null;
}

let sqlite3: Sqlite3Static | undefined;
let sqlite3Promise: Promise<Sqlite3Static> | undefined;
const persistentVfsEntriesByStorageKey = new Map<string, PersistentVfsEntry>();
const storageKeyByDb = new WeakMap<object, string>();

function persistentVfsStorageKey(storage: {
  directory: string;
  vfsName: string;
}): string {
  return `${storage.vfsName}\n${storage.directory}`;
}

function cachePersistentVfsInstallation(
  storageKey: string,
  operation: Promise<PersistentVfs>,
): PersistentVfsEntry {
  // Compare failures through the entry so an older rejected installation
  // cannot clear a newer retry installed after deletion.
  const entry: PersistentVfsEntry = {
    installation: operation.catch((error: unknown) => {
      if (persistentVfsEntriesByStorageKey.get(storageKey) === entry) {
        persistentVfsEntriesByStorageKey.delete(storageKey);
      }
      throw error instanceof Error
        ? error
        : new Error("Failed to install the persistent SQLite VFS.", {
            cause: error,
          });
    }),
    resume: null,
  };
  persistentVfsEntriesByStorageKey.set(storageKey, entry);
  return entry;
}

async function resumePersistentVfs(
  entry: PersistentVfsEntry,
): Promise<PersistentVfs> {
  if (entry.resume) {
    return entry.resume;
  }

  const resume = entry.installation.then(async (existing) => {
    if (existing.poolUtil.isPaused()) {
      await withSahPoolStepHangTimeout(
        existing.poolUtil.unpauseVfs(),
        SAHPOOL_STEP_HANG_TIMEOUT_MS,
      );
    }
    return existing;
  });
  entry.resume = resume;
  try {
    return await resume;
  } finally {
    if (entry.resume === resume) {
      entry.resume = null;
    }
  }
}

export async function loadSqlite3(): Promise<Sqlite3Static> {
  if (sqlite3) {
    return sqlite3;
  }

  if (!sqlite3Promise) {
    sqlite3Promise = runWithBunFetchLock(async () => {
      const instance = await loadSqlite3WithFilteredWarnings();
      sqlite3 = instance;
      return instance;
    });
  }

  return sqlite3Promise;
}

function resolveSahPoolInstallOptions(
  overrides: Parameters<typeof installSahPoolVfsWithRetry>[1],
) {
  return {
    directory: overrides?.directory ?? SAHPOOL_DIRECTORY_ROOT,
    initialDelayMs:
      overrides?.initialDelayMs ?? SAHPOOL_INSTALL_INITIAL_DELAY_MS,
    maxDelayMs: overrides?.maxDelayMs ?? SAHPOOL_INSTALL_MAX_DELAY_MS,
    now: overrides?.now ?? (() => Date.now()),
    stepHangTimeoutMs:
      overrides?.stepHangTimeoutMs ?? SAHPOOL_STEP_HANG_TIMEOUT_MS,
    totalBudgetMs: overrides?.totalBudgetMs ?? SAHPOOL_INSTALL_TOTAL_BUDGET_MS,
    vfsName: overrides?.vfsName ?? SAHPOOL_VFS_NAME_PREFIX,
  };
}

/**
 * Installs the SAHPool VFS, retrying while a previous worker still holds its OPFS
 * access handles (see the retry-constant comment), bounded by a wall-clock budget
 * with capped exponential backoff.
 *
 * Only the lock-contention race is retried; every other failure (no OPFS,
 * missing wasm) propagates on the first attempt so persistence fails fast.
 *
 * `overrides` exists purely so tests can shrink the budget/delays (production
 * intentionally waits several seconds of real time); production callers pass
 * nothing and get the module constants. `now` is injectable for the same reason.
 */
export async function installSahPoolVfsWithRetry(
  s: Sqlite3Static,
  overrides?: {
    directory?: string;
    totalBudgetMs?: number;
    initialDelayMs?: number;
    maxDelayMs?: number;
    stepHangTimeoutMs?: number;
    now?: () => number;
    vfsName?: string;
  },
): Promise<SAHPoolUtil> {
  const {
    directory,
    initialDelayMs,
    maxDelayMs,
    now,
    stepHangTimeoutMs,
    totalBudgetMs,
    vfsName,
  } = resolveSahPoolInstallOptions(overrides);

  // SQLite caches a rejected install by VFS name. Reacquire the handles on
  // retry and keep the pool files when another worker still owns them.
  const installOptions = {
    name: vfsName,
    directory,
    clearOnInit: false,
    forceReinitIfPreviouslyFailed: true,
    preserveOnInitFailure: true,
  };
  const startedAt = now();
  let nextDelayMs = initialDelayMs;

  for (;;) {
    try {
      return await withSahPoolStepHangTimeout(
        s.installOpfsSAHPoolVfs(installOptions),
        stepHangTimeoutMs,
      );
    } catch (error: unknown) {
      // A hung install (Android WebView can leave createSyncAccessHandle pending
      // forever under handle-cap contention) is surfaced, NOT retried in place: a
      // second concurrent install would only pile more half-acquired handles onto
      // the already-saturated origin. Surfacing it lets `initDatabase` reject
      // (instead of hanging past the app boot timeout), so the worker answers and is
      // torn down — releasing its handles — and the app re-attempts boot on a fresh
      // worker as the origin drains. See SAHPOOL_STEP_HANG_TIMEOUT_MS.
      if (error instanceof SahPoolStepTimeoutError) {
        throw error;
      }
      // A non-contention failure will never clear by waiting — rethrow now so the
      // app reaches its boot-error state immediately instead of after the budget.
      if (!isAccessHandleContentionError(error)) {
        throw error;
      }
      // Give up once the next backoff would exceed the total budget, so we always
      // surface the (real, persistent-looking) error rather than retry forever.
      if (now() - startedAt + nextDelayMs > totalBudgetMs) {
        throw error;
      }
      // The previous worker's handles release some time after its page is
      // discarded; back off (capped) and try to re-acquire them.
      await delay(nextDelayMs);
      nextDelayMs = Math.min(nextDelayMs * 2, maxDelayMs);
    }
  }
}

/**
 * Installs (once) the persistent VFS stack: the OPFS SyncAccessHandle Pool VFS
 * wrapped by the SQLite3MultipleCiphers codec VFS.
 *
 * The VFSes are registered globally in the WASM instance, so a worker reuses the
 * same VFS stack for repeated opens of the same database name. The SAHPool VFS
 * is synchronous and therefore needs neither `SharedArrayBuffer` nor
 * cross-origin isolation (COOP/COEP).
 *
 * Throws if OPFS is unavailable or the VFS stack cannot be installed —
 * persistence is a hard requirement once requested, never a silent fall back to
 * memory.
 */
async function loadPersistentVfs(
  s: Sqlite3Static,
  dbName: string,
): Promise<PersistentVfs> {
  const storage = persistentSahPoolStorageForDbName(dbName);
  const storageKey = persistentVfsStorageKey(storage);

  if (typeof s.installOpfsSAHPoolVfs !== "function") {
    throw new Error(
      "Persistent storage requested but the SQLite build does not provide installOpfsSAHPoolVfs.",
    );
  }

  const existingEntry = persistentVfsEntriesByStorageKey.get(storageKey);
  if (existingEntry) {
    return resumePersistentVfs(existingEntry);
  }

  const installation = (async () => {
    const poolUtil = await installSahPoolVfsWithRetry(s, {
      directory: storage.directory,
      vfsName: storage.vfsName,
    });
    // reserveMinimumCapacity also opens SyncAccessHandles, so it can hang under
    // the same Android handle-cap contention; bound it too so a stalled
    // reservation rejects instead of leaving the worker silent forever.
    await withSahPoolStepHangTimeout(
      poolUtil.reserveMinimumCapacity(SAHPOOL_MINIMUM_CAPACITY),
      SAHPOOL_STEP_HANG_TIMEOUT_MS,
    );
    const cipherVfsName = createCipherVfs(s, poolUtil.vfsName);
    const resolved: PersistentVfs = {
      poolUtil,
      cipherVfsName,
      destroyCipherWrapper: () => destroyCipherVfs(s, cipherVfsName),
    };
    return resolved;
  })();

  return cachePersistentVfsInstallation(storageKey, installation).installation;
}

async function openDatabaseForMode(
  s: Sqlite3Static,
  dbName: string,
  persistence: DatabasePersistenceMode,
): Promise<InstanceType<Sqlite3Static["oo1"]["DB"]>> {
  if (persistence === "memory") {
    return new s.oo1.DB(dbName);
  }

  const { cipherVfsName } = await loadPersistentVfs(s, dbName);
  // Open against the cipher-capable wrapper VFS (not the bare SAHPool VFS) so the
  // encryption PRAGMAs below succeed. "c" = create-if-missing, read/write.
  const db = new s.oo1.DB(dbName, "c", cipherVfsName);
  const storage = persistentSahPoolStorageForDbName(dbName);
  storageKeyByDb.set(db, persistentVfsStorageKey(storage));
  return db;
}

export async function initDatabase(
  options: DatabaseWorkerInitOptions,
): Promise<InstanceType<Sqlite3Static["oo1"]["DB"]>> {
  const s = await loadSqlite3();
  const persistence = options.persistence ?? "memory";

  return runWithBunFetchLock(async () => {
    const db = await openDatabaseForMode(s, options.dbName, persistence);
    try {
      db.exec(`PRAGMA cipher='${options.cipher}'`);
      db.exec(`PRAGMA key='${options.key}'`);
      if (persistence === "opfs-sahpool") holdPersistentDatabaseLock(db);
    } catch (error) {
      // The caller never gets `db`, so release its pool's access handles here.
      await closeDatabase(db);
      throw error;
    }
    return db;
  });
}

/**
 * The VFS entries a teardown releases: the database's own, none for a database
 * without one, or every entry when no database was opened. `forget` also drops
 * them from the registry.
 */
function takeTeardownVfsEntries(
  storageKey: string | undefined,
  hasDb: boolean,
  forget: boolean,
): (PersistentVfsEntry | undefined)[] {
  if (storageKey) {
    const entry = persistentVfsEntriesByStorageKey.get(storageKey);
    if (forget) persistentVfsEntriesByStorageKey.delete(storageKey);
    return [entry];
  }
  if (hasDb) return [];
  const entries = [...persistentVfsEntriesByStorageKey.values()];
  if (forget) persistentVfsEntriesByStorageKey.clear();
  return entries;
}

async function teardownDatabase(
  db: InstanceType<Sqlite3Static["oo1"]["DB"]> | null,
  releaseVfs: (vfs: PersistentVfs) => void | Promise<void>,
  forgetVfs: boolean,
): Promise<void> {
  const storageKey = db ? storageKeyByDb.get(db) : undefined;

  try {
    db?.close();
  } catch {
    // Already closed or in a bad state; we are tearing down regardless.
  }

  if (db) {
    storageKeyByDb.delete(db);
  }

  const vfsEntries = takeTeardownVfsEntries(storageKey, db !== null, forgetVfs);

  for (const vfsEntry of vfsEntries) {
    if (!vfsEntry) {
      continue;
    }
    try {
      await releaseVfs(await (vfsEntry.resume ?? vfsEntry.installation));
    } catch {
      // The install may have failed, or release may throw; swallow so this stays
      // a no-throw best-effort teardown. Terminating the worker releases the
      // handles regardless, and the next boot's contention retry covers the gap.
    }
  }
}

/**
 * Gracefully tear down a database, releasing (but not deleting) the SAHPool
 * VFS's OPFS access handles via `pauseVfs()`. The retained worker can unpause
 * and reuse this VFS, while a replacement worker can acquire the freed handles.
 */
export function closeDatabase(
  db: InstanceType<Sqlite3Static["oo1"]["DB"]> | null,
): Promise<void> {
  return teardownDatabase(
    db,
    (vfs) => {
      vfs.poolUtil.pauseVfs();
    },
    false,
  );
}

/**
 * Permanently destroy a persistent database: close it, then `wipeFiles()` +
 * `removeVfs()` so the OPFS-backed bytes are gone (not merely released for the
 * next worker, as {@link closeDatabase} does). For an in-memory database there
 * is nothing on disk, so this is just a close.
 */
export function deleteDatabase(
  db: InstanceType<Sqlite3Static["oo1"]["DB"]> | null,
): Promise<void> {
  return teardownDatabase(
    db,
    async (vfs) => {
      // A prior close leaves the pool paused. Reacquire its handles before
      // wiping so deletion is not silently skipped by a paused-pool failure.
      // Always unregister the cipher wrapper and remove the VFS in finally:
      // `forgetVfs` already dropped this entry from the worker cache, so an
      // early throw must not leave a stranded WASM VFS in a shared worker.
      try {
        if (vfs.poolUtil.isPaused()) {
          await withSahPoolStepHangTimeout(
            vfs.poolUtil.unpauseVfs(),
            SAHPOOL_STEP_HANG_TIMEOUT_MS,
          );
        }
        // Wipe first: wrapper teardown depends on an optional untyped wasm
        // export, and its failure must never leave encrypted bytes intact.
        await vfs.poolUtil.wipeFiles();
      } finally {
        try {
          vfs.destroyCipherWrapper();
        } finally {
          await vfs.poolUtil.removeVfs();
        }
      }
    },
    true,
  );
}

/**
 * Whether this worker has installed a persistent SAHPool VFS. An installed
 * pool holds, or can resume, access handles on its OPFS files, so a device
 * reset must wipe OPFS before the first one.
 */
export function hasPersistentVfs(): boolean {
  return persistentVfsEntriesByStorageKey.size > 0;
}

export { execDatabaseStatement } from "./executeStatement";
