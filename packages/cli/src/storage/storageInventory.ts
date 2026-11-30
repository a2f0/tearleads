import {
  existsSync,
  lstatSync,
  readdirSync,
  rmdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, join } from "node:path";
import type { TargetName } from "../targets";
import { errorCode } from "./errorCode";
import {
  acquireStoreLock,
  type StoreLock,
  type StoreLockOptions,
  storeLockHolder,
} from "./storageLock";
import {
  listStores,
  type StoreLocation,
  storeLocation,
  targetDirectory,
} from "./storagePaths";

export interface StoreSummary {
  readonly blobBytes: number;
  readonly blobCount: number;
  /** Null when the store has no database yet. */
  readonly databaseBytes: number | null;
  /** The process id using the store now, if any. */
  readonly heldByPid: number | null;
  readonly signingFingerprint: string;
}

function fileBytes(path: string): number | null {
  try {
    return statSync(path).size;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

function entryNames(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
}

/**
 * The sizes of the regular files in `directory`; links are not followed. A
 * file a running command removes while this looks is left out.
 */
function fileSizes(directory: string): number[] {
  const sizes: number[] = [];
  for (const name of entryNames(directory)) {
    try {
      const entry = lstatSync(join(directory, name));
      if (entry.isFile()) sizes.push(entry.size);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
  }
  return sizes;
}

function summarize(store: StoreLocation): StoreSummary {
  const blobSizes = fileSizes(store.blobDirectory);
  return {
    blobBytes: blobSizes.reduce((total, bytes) => total + bytes, 0),
    blobCount: blobSizes.length,
    databaseBytes: fileBytes(store.databaseFile),
    heldByPid: storeLockHolder(store.lockFile)?.pid ?? null,
    signingFingerprint: store.signingFingerprint,
  };
}

/** What each of the target's stores holds, without opening any of them. */
export function summarizeStores(
  dataDir: string,
  target: TargetName,
): StoreSummary[] {
  return listStores(dataDir, target).map(summarize);
}

/** Removes a directory that is already empty; anything else stays. */
function removeIfEmpty(directory: string): void {
  try {
    rmdirSync(directory);
  } catch (error) {
    const code = errorCode(error);
    if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "ENOENT") {
      throw error;
    }
  }
}

/**
 * Removes everything in a store but its lock file, which its holder removes
 * last. That includes a takeover marker left by a command that died: none
 * can succeed while `lock` is live.
 */
export function removeStoreContents(store: StoreLocation, lock: StoreLock) {
  const lockName = basename(store.lockFile);
  for (const name of entryNames(store.directory)) {
    if (name === lockName) continue;
    // A clear stalled long enough to lose the lock must not remove what the
    // next command has since written.
    lock.assertHeld();
    rmSync(join(store.directory, name), { force: true, recursive: true });
  }
}

/**
 * Clears one store under its lock, so a command using it finishes first.
 * A store another clear removed in the meantime is already done.
 */
async function clearStore(
  store: StoreLocation,
  lockOptions: StoreLockOptions | undefined,
): Promise<void> {
  let lock: StoreLock;
  try {
    lock = await acquireStoreLock(store.lockFile, lockOptions);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  try {
    removeStoreContents(store, lock);
  } finally {
    lock.release();
  }
  // A command that took the lock since then keeps its directory.
  removeIfEmpty(store.directory);
}

/**
 * Removes one identity's store for `target` under its lock, and removes the
 * target directory if it is now empty. Returns whether the store was removed.
 */
export async function clearIdentityStore(
  dataDir: string,
  target: TargetName,
  signingFingerprint: string,
  lockOptions?: StoreLockOptions,
): Promise<boolean> {
  const targetDir = targetDirectory(dataDir, target);
  try {
    const targetEntry = lstatSync(targetDir);
    if (targetEntry.isSymbolicLink()) {
      throw new Error(
        `${targetDir} is a symbolic link; local data must be in a real directory.`,
      );
    }
    if (!targetEntry.isDirectory()) return false;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
  const store = storeLocation(dataDir, target, signingFingerprint);
  try {
    const storeEntry = lstatSync(store.directory);
    if (storeEntry.isSymbolicLink() || !storeEntry.isDirectory()) return false;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
  await clearStore(store, lockOptions);
  removeIfEmpty(targetDir);
  return !existsSync(store.directory);
}

/**
 * Removes every store saved for `target` and returns how many are gone. A
 * store that stays busy stops the clear with `StoreBusyError`.
 */
export async function clearStores(
  dataDir: string,
  target: TargetName,
  lockOptions?: StoreLockOptions,
): Promise<number> {
  const stores = listStores(dataDir, target);
  for (const store of stores) await clearStore(store, lockOptions);
  if (stores.length > 0) removeIfEmpty(targetDirectory(dataDir, target));
  return stores.filter((store) => !existsSync(store.directory)).length;
}
