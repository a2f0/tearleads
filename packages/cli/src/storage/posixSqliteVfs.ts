import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { createCipherVfs } from "@tearleads/sqlite-worker/cipher-vfs";
import type { loadSqlite3 } from "@tearleads/sqlite-worker/load-sqlite3";

type Sqlite3 = Awaited<ReturnType<typeof loadSqlite3>>;
type ResultCode = ReturnType<Sqlite3["capi"]["sqlite3_vfs_register"]>;
type InstallVfsOptions = Parameters<Sqlite3["vfs"]["installVfs"]>[0];
type IoMethods = NonNullable<InstallVfsOptions["io"]>["methods"];
type VfsMethods = NonNullable<InstallVfsOptions["vfs"]>["methods"];

/**
 * A SQLite VFS over `node:fs`, wrapped by the SQLite3MultipleCiphers codec so
 * every page reaches the disk encrypted. The WebAssembly build has no file
 * system of its own outside a browser, so this is how a store's database
 * persists.
 *
 * It takes no operating-system locks: the store lock (`storageLock.ts`) gives
 * a store one process at a time, and each admitted database supplies a check
 * of that lock, which runs before the VFS locks, writes, truncates, creates,
 * or deletes a file.
 *
 * Only an admitted database and its rollback journal can be opened. SQLite's
 * unnamed temporary files are refused, since the codec would not encrypt
 * them; a database opened here must keep them in memory
 * (`PRAGMA temp_store=MEMORY`).
 */
export interface PosixVfs {
  /**
   * Lets SQLite open `databaseFile` and its rollback journal until the
   * returned function is called. `assertWritable` throws to fail an operation
   * that would lock or change the file.
   */
  admit(databaseFile: string, assertWritable: () => void): () => void;
  /** The VFS to open databases against: the cipher wrapper around this one. */
  readonly cipherVfsName: string;
  /**
   * The error behind a failed operation since the last call, handed over
   * once. Call it before a statement to drop an error nobody collected.
   */
  takeLastError(): unknown;
}

const VFS_NAME = "tearleads-posix";
const JOURNAL_SUFFIX = "-journal";
const MAX_PATHNAME = 1024;
/** Below SQLite's minimum, so it uses 512 bytes, as its own Unix VFS does. */
const DEFAULT_SECTOR_SIZE = 0;
const DAY_MS = 86_400_000;
/** Milliseconds from the Julian day epoch to the Unix epoch. */
const UNIX_EPOCH_JULIAN_MS = 2440587.5 * DAY_MS;

interface OpenFile {
  readonly assertWritable: () => void;
  readonly deleteOnClose: boolean;
  readonly descriptor: number;
  /**
   * Whether the file's directory entry may not be on disk yet. A file SQLite
   * may have just created has its directory flushed with its first sync, as
   * SQLite's own Unix VFS does for a new journal: a journal lost to a power
   * failure after pages were overwritten could not roll them back.
   */
  directorySyncPending: boolean;
  readonly path: string;
}

/** What the VFS's methods share. */
interface VfsState {
  /** Each admitted database's lock check, by path. */
  readonly admitted: Map<string, () => void>;
  readonly capi: Sqlite3["capi"];
  /** Runs `work`, turning a throw into `code` and keeping it for the caller. */
  failing(code: ResultCode, work: () => ResultCode): ResultCode;
  /** Open files, by SQLite's pointer to each. */
  readonly files: Map<number, OpenFile>;
  readonly wasm: Sqlite3["wasm"];
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

/** Flushes the directory entry of `path`, so the file survives a power loss. */
function syncDirectoryOf(path: string): void {
  const directory = openSync(dirname(path), constants.O_RDONLY);
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

/** The lock check for a database or its journal; none for any other path. */
function guardFor(
  { admitted }: VfsState,
  path: string | null,
): (() => void) | undefined {
  if (path === null) return undefined;
  return (
    admitted.get(path) ??
    (path.endsWith(JOURNAL_SUFFIX)
      ? admitted.get(path.slice(0, -JOURNAL_SUFFIX.length))
      : undefined)
  );
}

function opened({ files }: VfsState, pFile: number): OpenFile {
  const file = files.get(pFile);
  if (!file) throw new Error("SQLite used a file this VFS did not open.");
  return file;
}

function readFile(
  state: VfsState,
  pFile: number,
  pBuffer: number,
  amount: number,
  offset: number,
): ResultCode {
  const { capi, wasm } = state;
  const { descriptor } = opened(state, pFile);
  const start = Number(pBuffer);
  let read = 0;
  while (read < amount) {
    const count = readSync(
      descriptor,
      wasm.heap8u(),
      start + read,
      amount - read,
      Number(offset) + read,
    );
    if (count === 0) break;
    read += count;
  }
  if (read === amount) return capi.SQLITE_OK;
  // SQLite expects the rest of a short read zeroed.
  wasm.heap8u().fill(0, start + read, start + amount);
  return capi.SQLITE_IOERR_SHORT_READ;
}

function writeFile(
  state: VfsState,
  pFile: number,
  pBuffer: number,
  amount: number,
  offset: number,
): ResultCode {
  const file = opened(state, pFile);
  file.assertWritable();
  const start = Number(pBuffer);
  let written = 0;
  while (written < amount) {
    written += writeSync(
      file.descriptor,
      state.wasm.heap8u(),
      start + written,
      amount - written,
      Number(offset) + written,
    );
  }
  return state.capi.SQLITE_OK;
}

function ioMethods(state: VfsState): IoMethods {
  const { capi, failing, files, wasm } = state;
  return {
    xCheckReservedLock(_pFile, pOut) {
      wasm.poke32(pOut, 0);
      return capi.SQLITE_OK;
    },
    xClose: (pFile) =>
      failing(capi.SQLITE_IOERR_CLOSE, () => {
        const file = files.get(pFile);
        if (!file) return capi.SQLITE_OK;
        files.delete(pFile);
        closeSync(file.descriptor);
        if (file.deleteOnClose) unlinkSync(file.path);
        return capi.SQLITE_OK;
      }),
    xDeviceCharacteristics: () => capi.SQLITE_OK,
    xFileControl: () => capi.SQLITE_NOTFOUND,
    xFileSize: (pFile, pSize) =>
      failing(capi.SQLITE_IOERR_FSTAT, () => {
        const { size } = fstatSync(opened(state, pFile).descriptor);
        wasm.poke64(pSize, BigInt(size));
        return capi.SQLITE_OK;
      }),
    xLock: (pFile) =>
      failing(capi.SQLITE_IOERR_LOCK, () => {
        opened(state, pFile).assertWritable();
        return capi.SQLITE_OK;
      }),
    xRead: (pFile, pBuffer, amount, offset) =>
      failing(capi.SQLITE_IOERR_READ, () =>
        readFile(state, pFile, pBuffer, amount, offset),
      ),
    xSectorSize: () => DEFAULT_SECTOR_SIZE,
    xSync: (pFile) =>
      failing(capi.SQLITE_IOERR_FSYNC, () => {
        const file = opened(state, pFile);
        fsyncSync(file.descriptor);
        if (file.directorySyncPending) {
          syncDirectoryOf(file.path);
          file.directorySyncPending = false;
        }
        return capi.SQLITE_OK;
      }),
    xTruncate: (pFile, size) =>
      failing(capi.SQLITE_IOERR_TRUNCATE, () => {
        const file = opened(state, pFile);
        file.assertWritable();
        ftruncateSync(file.descriptor, Number(size));
        return capi.SQLITE_OK;
      }),
    xUnlock: () => capi.SQLITE_OK,
    xWrite: (pFile, pBuffer, amount, offset) =>
      failing(capi.SQLITE_IOERR_WRITE, () =>
        writeFile(state, pFile, pBuffer, amount, offset),
      ),
  };
}

/** The `open(2)` flags for SQLite's open flags. */
function openMode(capi: Sqlite3["capi"], flags: number): number {
  let mode =
    flags & capi.SQLITE_OPEN_READONLY ? constants.O_RDONLY : constants.O_RDWR;
  if (flags & capi.SQLITE_OPEN_CREATE) mode |= constants.O_CREAT;
  if (flags & capi.SQLITE_OPEN_EXCLUSIVE) mode |= constants.O_EXCL;
  // A link here would send the database's pages somewhere else.
  return mode | constants.O_NOFOLLOW;
}

/** Opens the file SQLite named and returns it, or throws. */
function openFile(state: VfsState, zName: number, flags: number): OpenFile {
  const { capi, wasm } = state;
  const path = zName ? wasm.cstrToJs(zName) : null;
  const assertWritable = guardFor(state, path);
  if (!path || !assertWritable) {
    throw new Error(
      `SQLite asked to open ${path ?? "a temporary file"}, outside a store.`,
    );
  }
  const mayCreate = (flags & capi.SQLITE_OPEN_CREATE) !== 0;
  if (mayCreate) assertWritable();
  return {
    assertWritable,
    deleteOnClose: (flags & capi.SQLITE_OPEN_DELETEONCLOSE) !== 0,
    descriptor: openSync(path, openMode(capi, flags), 0o600),
    directorySyncPending: mayCreate,
    path,
  };
}

function deleteFile(
  state: VfsState,
  zName: number,
  syncDirectory: number,
): ResultCode {
  const { capi, wasm } = state;
  const path = wasm.cstrToJs(zName);
  const assertWritable = guardFor(state, path);
  if (!path || !assertWritable) {
    throw new Error(`SQLite asked to delete ${path}, outside a store.`);
  }
  assertWritable();
  try {
    unlinkSync(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    return capi.SQLITE_IOERR_DELETE_NOENT;
  }
  // Deleting the journal is the commit; this makes it durable.
  if (syncDirectory) syncDirectoryOf(path);
  return capi.SQLITE_OK;
}

function vfsMethods(state: VfsState, pIoMethods: number): VfsMethods {
  const { capi, failing, files, wasm } = state;
  return {
    xAccess(_pVfs, zName, _flags, pOut) {
      const path = wasm.cstrToJs(zName);
      const exists = guardFor(state, path) && path && existsSync(path);
      wasm.poke32(pOut, exists ? 1 : 0);
      return capi.SQLITE_OK;
    },
    xCurrentTime(_pVfs, pOut) {
      wasm.poke(pOut, (UNIX_EPOCH_JULIAN_MS + Date.now()) / DAY_MS, "double");
      return capi.SQLITE_OK;
    },
    xCurrentTimeInt64(_pVfs, pOut) {
      wasm.poke(pOut, UNIX_EPOCH_JULIAN_MS + Date.now(), "i64");
      return capi.SQLITE_OK;
    },
    xDelete: (_pVfs, zName, syncDirectory) =>
      failing(capi.SQLITE_IOERR_DELETE, () =>
        deleteFile(state, zName, syncDirectory),
      ),
    xFullPathname: (_pVfs, zName, nOut, pOut) =>
      wasm.cstrncpy(pOut, zName, nOut) < nOut
        ? capi.SQLITE_OK
        : capi.SQLITE_CANTOPEN,
    xGetLastError: () => undefined,
    xOpen: (_pVfs, zName, pFile, flags, pOutFlags) =>
      failing(capi.SQLITE_CANTOPEN, () => {
        files.set(pFile, openFile(state, zName, flags));
        const file = new capi.sqlite3_file(pFile);
        file.$pMethods = pIoMethods;
        file.dispose();
        if (pOutFlags) wasm.poke32(pOutFlags, flags);
        return capi.SQLITE_OK;
      }),
    xRandomness(_pVfs, byteCount, pOut) {
      const random = crypto.getRandomValues(new Uint8Array(byteCount));
      wasm.heap8u().set(random, Number(pOut));
      return capi.SQLITE_OK;
    },
    xSleep: () => capi.SQLITE_OK,
  };
}

function installPosixVfs(sqlite3: Sqlite3): PosixVfs {
  const { capi, wasm } = sqlite3;
  let lastError: unknown;
  const state: VfsState = {
    admitted: new Map(),
    capi,
    failing(code, work) {
      try {
        return work();
      } catch (error) {
        lastError = error;
        return code;
      }
    },
    files: new Map(),
    wasm,
  };

  const io = new capi.sqlite3_io_methods();
  // The struct member, which the typings declare without its `$` prefix.
  Reflect.set(io, "$iVersion", 1);
  sqlite3.vfs.installVfs({ io: { methods: ioMethods(state), struct: io } });

  const vfs = new capi.sqlite3_vfs();
  const file = new capi.sqlite3_file();
  vfs.$iVersion = 2;
  vfs.$szOsFile = file.structInfo.sizeof;
  vfs.$mxPathname = MAX_PATHNAME;
  file.dispose();
  sqlite3.vfs.installVfs({
    vfs: {
      methods: vfsMethods(state, io.pointer),
      name: VFS_NAME,
      struct: vfs,
    },
  });

  return {
    admit(databaseFile, assertWritable) {
      if (state.admitted.has(databaseFile)) {
        throw new Error(`${databaseFile} is already open in this process.`);
      }
      state.admitted.set(databaseFile, assertWritable);
      return () => {
        // Called again after the file was reopened, this is not its opener.
        if (state.admitted.get(databaseFile) === assertWritable) {
          state.admitted.delete(databaseFile);
        }
      };
    },
    cipherVfsName: createCipherVfs(sqlite3, VFS_NAME),
    takeLastError() {
      const error = lastError;
      lastError = undefined;
      return error;
    },
  };
}

const installed = new WeakMap<Sqlite3, PosixVfs>();

/** This SQLite instance's file VFS, installed on first use. */
export function posixVfsFor(sqlite3: Sqlite3): PosixVfs {
  let vfs = installed.get(sqlite3);
  if (!vfs) {
    vfs = installPosixVfs(sqlite3);
    installed.set(sqlite3, vfs);
  }
  return vfs;
}
