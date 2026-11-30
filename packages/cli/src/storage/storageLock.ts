import {
  closeSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeSync,
} from "node:fs";
import { hostname } from "node:os";

/**
 * One store has one writer at a time: SQLite reaches the file through a VFS
 * that takes no operating-system locks, so two commands sharing a store would
 * corrupt it. Each command holds this lock file from before it opens the
 * store until after it closes it.
 *
 * The file names its holder and its modification time is the holder's
 * heartbeat. A waiter takes over a lock whose holder exited on this host, or
 * whose heartbeat stopped for `staleAfterMs` (a holder on another host, or a
 * reused process id). A holder that stalls that long, as when suspended,
 * finds out through `assertHeld` before it writes again.
 */
export interface StoreLock {
  /** Throws once another process has taken the lock over. */
  assertHeld(): void;
  /** Removes the lock if this process still holds it. Safe to repeat. */
  release(): void;
}

export interface StoreLockOptions {
  /** How often the holder renews the lock. */
  readonly heartbeatMs?: number;
  /** How the lock names this machine; a holder elsewhere cannot be probed. */
  readonly hostname?: string;
  readonly isProcessAlive?: (pid: number) => boolean;
  /** How long a lock goes without a heartbeat before a waiter takes it. */
  readonly staleAfterMs?: number;
  /** How long to wait for a busy store before giving up. */
  readonly waitMs?: number;
}

const HEARTBEAT_MS = 5_000;
const STALE_AFTER_MS = 30_000;
const WAIT_MS = 30_000;
const POLL_MS = 50;
/** A takeover holds its marker for microseconds; one this old was abandoned. */
const TAKEOVER_ABANDONED_MS = 10_000;

interface LockHolder {
  readonly hostname: string;
  readonly pid: number;
  readonly token: string;
}

interface ObservedLock {
  /** Null while the holder is still writing the file, or if it is not ours. */
  readonly holder: LockHolder | null;
  readonly modifiedAtMs: number;
  readonly text: string;
}

/** Thrown when a store stays locked by another command for the whole wait. */
export class StoreBusyError extends Error {
  constructor(holder: LockHolder | null) {
    const who = holder ? ` (process ${holder.pid} on ${holder.hostname})` : "";
    super(
      `Another tearleads command${who} is using this account's local data. Wait for it to finish, then try again.`,
    );
    this.name = "StoreBusyError";
  }
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return errorCode(error) === "EPERM";
  }
}

function parseHolder(text: string): LockHolder | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const host = Reflect.get(value, "hostname");
  const pid = Reflect.get(value, "pid");
  const token = Reflect.get(value, "token");
  return typeof host === "string" &&
    typeof pid === "number" &&
    Number.isSafeInteger(pid) &&
    pid > 0 &&
    typeof token === "string"
    ? { hostname: host, pid, token }
    : null;
}

/** The lock file as it is now, or null when there is none. */
function observe(lockFile: string): ObservedLock | null {
  try {
    const text = readFileSync(lockFile, "utf8");
    return {
      holder: parseHolder(text),
      modifiedAtMs: statSync(lockFile).mtimeMs,
      text,
    };
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

/** Creates `path` holding `text`, or returns false if it already exists. */
function createExclusive(path: string, text: string): boolean {
  let descriptor: number;
  try {
    descriptor = openSync(path, "wx", 0o600);
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false;
    throw error;
  }
  try {
    writeSync(descriptor, text);
  } finally {
    closeSync(descriptor);
  }
  return true;
}

/** The holder of the lock at `lockFile`, or null when nothing holds it. */
export function storeLockHolder(lockFile: string): LockHolder | null {
  return observe(lockFile)?.holder ?? null;
}

/**
 * Takes the lock at `lockFile`, whose directory must exist, waiting up to
 * `waitMs` for another command to release it.
 */
export async function acquireStoreLock(
  lockFile: string,
  options: StoreLockOptions = {},
): Promise<StoreLock> {
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
  const staleAfterMs = options.staleAfterMs ?? STALE_AFTER_MS;
  const host = options.hostname ?? hostname();
  const isAlive = options.isProcessAlive ?? processIsAlive;
  const holder: LockHolder = {
    hostname: host,
    pid: process.pid,
    token: crypto.randomUUID(),
  };
  const text = `${JSON.stringify(holder)}\n`;

  const isStale = (observed: ObservedLock): boolean =>
    Date.now() - observed.modifiedAtMs > staleAfterMs ||
    (observed.holder !== null &&
      observed.holder.hostname === host &&
      !isAlive(observed.holder.pid));

  /**
   * Removes the stale lock `seen`, and reports whether it did. Takeovers run
   * one at a time behind a marker file, and each looks again once it holds
   * the marker: only its holder or a takeover removes a lock, so the lock it
   * then finds stale is the one it removes, never a newer holder's.
   */
  const takeOver = (seen: ObservedLock): boolean => {
    const marker = `${lockFile}.takeover`;
    if (!createExclusive(marker, text)) {
      const abandoned = observe(marker);
      if (
        abandoned &&
        Date.now() - abandoned.modifiedAtMs > TAKEOVER_ABANDONED_MS
      ) {
        rmSync(marker, { force: true });
      }
      return false;
    }
    try {
      const current = observe(lockFile);
      if (!current || current.text !== seen.text || !isStale(current)) {
        return false;
      }
      rmSync(lockFile, { force: true });
      return true;
    } finally {
      rmSync(marker, { force: true });
    }
  };

  const deadline = Date.now() + (options.waitMs ?? WAIT_MS);
  while (!createExclusive(lockFile, text)) {
    const observed = observe(lockFile);
    if (observed && isStale(observed) && takeOver(observed)) continue;
    if (Date.now() >= deadline)
      throw new StoreBusyError(observed?.holder ?? null);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }

  let status: "held" | "lost" | "released" = "held";
  let confirmedAtMs = Date.now();
  /** Renews the heartbeat, or marks the lock lost if another holds it. */
  const confirm = (): void => {
    if (status !== "held") return;
    if (observe(lockFile)?.holder?.token !== holder.token) {
      status = "lost";
      clearInterval(heartbeat);
      return;
    }
    const now = new Date();
    utimesSync(lockFile, now, now);
    confirmedAtMs = now.getTime();
  };
  const heartbeat = setInterval(confirm, heartbeatMs);
  // A command that has finished must not wait on its heartbeat to exit.
  heartbeat.unref();

  return {
    assertHeld() {
      // A lock is only taken over after going `staleAfterMs` unrenewed, which
      // is longer than this, so a recent heartbeat proves it is still ours.
      if (Date.now() - confirmedAtMs > heartbeatMs * 2) confirm();
      if (status !== "held") {
        throw new Error(
          "This command lost its hold on the account's local data to another tearleads command, so it stopped before writing.",
        );
      }
    },
    release() {
      if (status === "held") {
        clearInterval(heartbeat);
        if (observe(lockFile)?.holder?.token === holder.token) {
          rmSync(lockFile, { force: true });
        }
      }
      status = "released";
    },
  };
}
