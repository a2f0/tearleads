// Helpers that drive the real OPFS-SAHPool VFS and the SQLite3MultipleCiphers
// codec over the in-memory OPFS shim, below `initDatabase`, so a test can open
// several pools ("workers") in one process and read the pool's files.
import type { Sqlite3Static } from "@tearleads/sqlite-instance";
import { destroyCipherVfs } from "../src/cipherVfs";
import { installSahPoolVfsWithRetry } from "../src/loadSqlite3";
import { persistentSahPoolStorageForDbName } from "../src/sahPoolStorage";
import type { OpfsTreeSnapshot } from "./opfsMemoryShim";

export type SahPoolUtil = Awaited<
  ReturnType<Sqlite3Static["installOpfsSAHPoolVfs"]>
>;
export type Database = InstanceType<Sqlite3Static["oo1"]["DB"]>;

export interface EncryptedPool {
  readonly poolUtil: SahPoolUtil;
  readonly cipherVfsName: string;
}

// Wrap an already-installed SAHPool with the SQLite3MultipleCiphers codec VFS so
// `PRAGMA key=` works. Idempotent: a single wasm instance keeps its VFS registry
// across reopens, so reuse the wrapper if it already exists (a fresh browser
// worker would always start clean). Mirrors createCipherVfs in loadSqlite3.ts.
function ensureCipherVfs(s: Sqlite3Static, underlyingVfsName: string): string {
  const existing = s.capi
    .sqlite3_js_vfs_list()
    .find(
      (name) => name !== underlyingVfsName && name.includes(underlyingVfsName),
    );
  if (existing) {
    return existing;
  }

  const create = Reflect.get(s.capi, "sqlite3mc_vfs_create");
  if (typeof create !== "function") {
    throw new Error("This SQLite build does not provide sqlite3mc_vfs_create.");
  }
  const before = new Set(s.capi.sqlite3_js_vfs_list());
  const rc: unknown = Reflect.apply(create, s.capi, [underlyingVfsName, 0]);
  if (typeof rc !== "number" || rc !== 0) {
    throw new Error(`sqlite3mc_vfs_create failed (rc=${String(rc)}).`);
  }
  const created = s.capi
    .sqlite3_js_vfs_list()
    .filter((name) => !before.has(name));
  const cipherVfsName =
    created.find((name) => name.includes(underlyingVfsName)) ?? created[0];
  if (!cipherVfsName) {
    throw new Error("The multiple-ciphers VFS could not be located.");
  }
  return cipherVfsName;
}

// Install (or, on reopen within this process, re-acquire) the production
// per-db SAHPool stack for a database name. Uses the real install + naming.
export async function installEncryptedPool(
  s: Sqlite3Static,
  dbName: string,
  vfsNameOverride?: string,
): Promise<EncryptedPool> {
  const storage = persistentSahPoolStorageForDbName(dbName);
  const poolUtil = await installSahPoolVfsWithRetry(s, {
    directory: storage.directory,
    vfsName: vfsNameOverride ?? storage.vfsName,
  });
  // A reopen within the same process re-acquires the released OPFS handles,
  // re-reading file headers from disk == a fresh boot reading persisted bytes.
  if (poolUtil.isPaused()) {
    await poolUtil.unpauseVfs();
  }
  await poolUtil.reserveMinimumCapacity(12);
  return { poolUtil, cipherVfsName: ensureCipherVfs(s, poolUtil.vfsName) };
}

export function openEncrypted(
  s: Sqlite3Static,
  pool: EncryptedPool,
  dbName: string,
  key: string,
): Database {
  const db = new s.oo1.DB(dbName, "c", pool.cipherVfsName);
  db.exec("PRAGMA cipher='chacha20'");
  db.exec(`PRAGMA key='${key}'`);
  return db;
}

// Graceful close: drop the connection, then pauseVfs() to release OPFS handles
// without wiping files, so the next open re-reads page 1 from disk.
export function closeAndPause(
  db: Database | null,
  poolUtil: SahPoolUtil,
): void {
  try {
    db?.close();
  } catch {
    // already closing down
  }
  poolUtil.pauseVfs();
}

/**
 * Closes `db` and unregisters its pool and cipher wrapper from the shared
 * SQLite instance, for a test that opens many pools. Removes the pool's files.
 */
export async function closeAndRemovePool(
  s: Sqlite3Static,
  db: Database | null,
  pool: EncryptedPool,
): Promise<void> {
  try {
    db?.close();
  } catch {
    // already closing down
  }
  try {
    destroyCipherVfs(s, pool.cipherVfsName);
  } finally {
    await pool.poolUtil.removeVfs();
  }
}

/** Where the SAHPool keeps a file's SQLite bytes, after its own header. */
const POOL_HEADER_BYTES = 4096;
const POOL_PATH_BYTES = 512;

export interface PoolFile {
  /** The name SQLite opened the file by, such as `/app.db-journal`. */
  readonly path: string;
  /** The file's bytes as SQLite sees them. */
  readonly data: Uint8Array;
}

/** The files a database's pool currently maps to a name, read from OPFS. */
export function readPoolFiles(
  tree: OpfsTreeSnapshot,
  dbName: string,
): PoolFile[] {
  const { directory } = persistentSahPoolStorageForDbName(dbName);
  let dir: OpfsTreeSnapshot | undefined = tree;
  for (const segment of directory.split("/").filter(Boolean)) {
    dir = dir?.dirs[segment];
  }
  const slots = dir?.dirs[".opaque"]?.files ?? {};
  const files: PoolFile[] = [];
  for (const bytes of Object.values(slots)) {
    const end = bytes.subarray(0, POOL_PATH_BYTES).indexOf(0);
    const path = new TextDecoder().decode(
      bytes.subarray(0, end < 0 ? POOL_PATH_BYTES : end),
    );
    if (path.length > 0) {
      files.push({ data: bytes.slice(POOL_HEADER_BYTES), path });
    }
  }
  return files.sort((a, b) => a.path.localeCompare(b.path, "en"));
}
