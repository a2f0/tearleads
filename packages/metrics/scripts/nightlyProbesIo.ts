/**
 * Atomic JSON persistence and O_EXCL lockfile serialization for
 * `nightly-probes.json` so overlapping collector runs cannot clobber each
 * other's appended entries.
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseNightlyProbesHistory } from "../src/probes/nightlyProbes";
import type { NightlyProbesHistory } from "../src/probes/nightlyProbesTypes";

const LOCK_STALE_MS = 60_000;
const LOCK_WAIT_MS = 10_000;
const LOCK_POLL_MS = 25;

export async function loadExistingHistory(
  filePath: string,
): Promise<NightlyProbesHistory | null> {
  return existsSync(filePath)
    ? parseNightlyProbesHistory(JSON.parse(await readFile(filePath, "utf8")))
    : null;
}

export async function writeAtomicJson(
  outPath: string,
  history: NightlyProbesHistory,
): Promise<void> {
  await mkdir(dirname(outPath), { recursive: true });
  const tmpPath = join(
    dirname(outPath),
    `.nightly-probes.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    await writeFile(tmpPath, `${JSON.stringify(history, null, 2)}\n`, "utf8");
    await rename(tmpPath, outPath);
  } catch (error) {
    await rm(tmpPath, { force: true });
    throw error;
  }
}

async function reclaimStaleLock(lockPath: string): Promise<void> {
  try {
    const info = await stat(lockPath);
    if (Date.now() - info.mtimeMs <= LOCK_STALE_MS) return;
    // Move stale lock to a unique tombstone before unlinking so two waiters cannot unlink a live replacement lock.
    const tombstone = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
    await rename(lockPath, tombstone);
    await rm(tombstone, { force: true });
  } catch {
    // Lock was already released or reclaimed by another waiter.
  }
}

async function releaseOwnedLock(
  lockPath: string,
  ownerToken: string,
): Promise<void> {
  try {
    const current = await readFile(lockPath, "utf8");
    if (current === ownerToken) {
      await rm(lockPath, { force: true });
    }
  } catch {
    // Lock already gone.
  }
}

export async function withHistoryLock<T>(
  outPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  await mkdir(dirname(outPath), { recursive: true });
  const lockPath = `${outPath}.lock`;
  const ownerToken = `${process.pid}:${randomUUID()}\n`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (true) {
    try {
      const handle = await open(lockPath, "wx");
      try {
        await handle.writeFile(ownerToken, "utf8");
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : "";
      if (code !== "EEXIST") throw error;
      await reclaimStaleLock(lockPath);
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for nightly-probes lock: ${lockPath}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
  }
  try {
    return await fn();
  } finally {
    await releaseOwnedLock(lockPath, ownerToken);
  }
}
