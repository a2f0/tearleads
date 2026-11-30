import { readdirSync, rmdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { TargetName } from "../targets";
import {
  acquireStoreLock,
  type StoreLockOptions,
  storeLockHolder,
} from "./storageLock";
import {
  listStores,
  type StoreLocation,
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

function errorCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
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

function summarize(store: StoreLocation): StoreSummary {
  const blobSizes = entryNames(store.blobDirectory).map(
    (name) => fileBytes(join(store.blobDirectory, name)) ?? 0,
  );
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
 * Removes every store saved for `target` and returns how many there were.
 * Each is cleared under its lock, so a command using one finishes first; a
 * store that stays busy stops the clear with `StoreBusyError`.
 */
export async function clearStores(
  dataDir: string,
  target: TargetName,
  lockOptions?: StoreLockOptions,
): Promise<number> {
  const stores = listStores(dataDir, target);
  for (const store of stores) {
    const lock = await acquireStoreLock(store.lockFile, lockOptions);
    const lockName = basename(store.lockFile);
    try {
      for (const name of entryNames(store.directory)) {
        // The lock, and a takeover marker beside it, go last.
        if (name === lockName || name.startsWith(`${lockName}.`)) continue;
        rmSync(join(store.directory, name), { force: true, recursive: true });
      }
    } finally {
      lock.release();
    }
    // A command that took the lock since then keeps its directory.
    removeIfEmpty(store.directory);
  }
  if (stores.length > 0) removeIfEmpty(targetDirectory(dataDir, target));
  return stores.length;
}
