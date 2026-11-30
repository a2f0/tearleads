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
import { errorCode } from "./errorCode";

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
 * finds out through `assertHeld`, which reads the file again on every call:
 * the VFS calls it before each lock and write, so a holder that lost the lock
 * stops instead of writing beside the new one. `assertHeld` also renews an
 * overdue heartbeat, since a busy holder may not run its timer.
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
  /** Called once, when the lock is busy and this command starts to wait. */
  readonly onWait?: ((holderPid: number | null) => void) | undefined;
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

/** How a waiter judges whether a lock's holder is gone. */
interface Liveness {
  readonly hostname: string;
  readonly isProcessAlive: (pid: number) => boolean;
  readonly staleAfterMs: number;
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

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return errorCode(error) === "EPERM";
  }
}

function liveness(options: StoreLockOptions): Liveness {
  return {
    hostname: options.hostname ?? hostname(),
    isProcessAlive: options.isProcessAlive ?? processIsAlive,
    staleAfterMs: options.staleAfterMs ?? STALE_AFTER_MS,
  };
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

function isStale(observed: ObservedLock, live: Liveness): boolean {
  return (
    Date.now() - observed.modifiedAtMs > live.staleAfterMs ||
    (observed.holder !== null &&
      observed.holder.hostname === live.hostname &&
      !live.isProcessAlive(observed.holder.pid))
  );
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

/** The name of the marker a takeover of `lockFile` holds. */
function takeoverMarker(lockFile: string): string {
  return `${lockFile}.takeover`;
}

/**
 * The live holder of the lock at `lockFile`: null when nothing holds it, or
 * when the next command would take it over.
 */
export function storeLockHolder(
  lockFile: string,
  options: StoreLockOptions = {},
): LockHolder | null {
  const observed = observe(lockFile);
  return observed && !isStale(observed, liveness(options))
    ? observed.holder
    : null;
}

/** Removes a takeover marker left by a command that died holding it. */
function removeAbandonedMarker(marker: string): void {
  const abandoned = observe(marker);
  if (!abandoned) return;
  if (Date.now() - abandoned.modifiedAtMs <= TAKEOVER_ABANDONED_MS) return;
  // Looking again narrows, but cannot close, the gap in which another waiter
  // replaces this marker with a live one. A takeover that loses its marker
  // can at worst remove a fresh lock, whose holder then stops at its next
  // `assertHeld` rather than write beside a newer one.
  if (observe(marker)?.text === abandoned.text) rmSync(marker, { force: true });
}

/**
 * Removes the stale lock `seen`, and reports whether it did. Takeovers run
 * one at a time behind a marker file, and each looks again once it holds the
 * marker: only its holder or a takeover removes a lock, so the lock it then
 * finds stale is the one it removes, never a newer holder's.
 */
function takeOver(
  lockFile: string,
  seen: ObservedLock,
  live: Liveness,
  text: string,
): boolean {
  const marker = takeoverMarker(lockFile);
  if (!createExclusive(marker, text)) {
    removeAbandonedMarker(marker);
    return false;
  }
  try {
    const current = observe(lockFile);
    if (!current || current.text !== seen.text || !isStale(current, live)) {
      return false;
    }
    rmSync(lockFile, { force: true });
    return true;
  } finally {
    rmSync(marker, { force: true });
  }
}

/** Creates the lock, waiting out or taking over whoever holds it. */
async function waitForLock(
  lockFile: string,
  text: string,
  live: Liveness,
  waitMs: number,
  onWait: StoreLockOptions["onWait"],
): Promise<void> {
  const deadline = Date.now() + waitMs;
  let waiting = false;
  while (!createExclusive(lockFile, text)) {
    const observed = observe(lockFile);
    if (
      observed &&
      isStale(observed, live) &&
      takeOver(lockFile, observed, live, text)
    ) {
      continue;
    }
    if (Date.now() >= deadline) {
      throw new StoreBusyError(observed?.holder ?? null);
    }
    if (!waiting) onWait?.(observed?.holder?.pid ?? null);
    waiting = true;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/**
 * Takes the lock at `lockFile`, whose directory must exist, waiting up to
 * `waitMs` for another command to release it.
 */
export async function acquireStoreLock(
  lockFile: string,
  options: StoreLockOptions = {},
): Promise<StoreLock> {
  const live = liveness(options);
  const holder: LockHolder = {
    hostname: live.hostname,
    pid: process.pid,
    token: crypto.randomUUID(),
  };
  await waitForLock(
    lockFile,
    `${JSON.stringify(holder)}\n`,
    live,
    options.waitMs ?? WAIT_MS,
    options.onWait,
  );

  let status: "held" | "lost" | "released" = "held";
  /** Whether the file still names this process; a failed read says no. */
  const stillOurs = (): boolean => {
    if (status !== "held") return false;
    try {
      if (observe(lockFile)?.holder?.token === holder.token) return true;
    } catch {
      // A lock that cannot be read cannot be trusted either.
    }
    status = "lost";
    clearInterval(heartbeat);
    return false;
  };
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
  let renewedAtMs = Date.now();
  const renew = (): void => {
    try {
      const now = new Date();
      utimesSync(lockFile, now, now);
      renewedAtMs = now.getTime();
    } catch {
      // The lock went between the read and the renewal; the next check says so.
    }
  };
  const heartbeat = setInterval(() => {
    if (stillOurs()) renew();
  }, heartbeatMs);
  // A command that has finished must not wait on its heartbeat to exit.
  heartbeat.unref();

  return {
    assertHeld() {
      if (!stillOurs()) {
        throw new Error(
          "This command lost its hold on the account's local data to another tearleads command, so it stopped before writing.",
        );
      }
      // The timer alone is not enough: a long run of statements never
      // returns to the event loop, so no timer fires while a waiter watches
      // the heartbeat age.
      if (Date.now() - renewedAtMs >= heartbeatMs) renew();
    },
    release() {
      if (stillOurs()) rmSync(lockFile, { force: true });
      clearInterval(heartbeat);
      status = "released";
    },
  };
}
