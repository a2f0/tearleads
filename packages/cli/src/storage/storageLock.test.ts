import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireStoreLock,
  StoreBusyError,
  type StoreLock,
  storeLockHolder,
} from "./storageLock";

const created: string[] = [];
const held: StoreLock[] = [];

function lockPath(): string {
  const directory = mkdtempSync(join(tmpdir(), "tearleads-cli-lock-"));
  created.push(directory);
  return join(directory, "lock");
}

async function acquire(
  ...args: Parameters<typeof acquireStoreLock>
): Promise<StoreLock> {
  const lock = await acquireStoreLock(...args);
  held.push(lock);
  return lock;
}

/** A lock file as another command would have left it. */
function writeForeignLock(
  lockFile: string,
  holder: { hostname?: string; pid?: number },
  ageMs = 0,
): void {
  writeFileSync(
    lockFile,
    JSON.stringify({
      hostname: holder.hostname ?? "this-host",
      pid: holder.pid ?? 4242,
      token: "foreign",
    }),
  );
  const modified = new Date(Date.now() - ageMs);
  utimesSync(lockFile, modified, modified);
}

afterEach(() => {
  for (const lock of held.splice(0)) lock.release();
  for (const directory of created.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("a lock names its holder in a private file until released", async () => {
  const lockFile = lockPath();
  const lock = await acquire(lockFile, { hostname: "this-host" });

  expect(storeLockHolder(lockFile)).toEqual({
    hostname: "this-host",
    pid: process.pid,
    token: expect.any(String),
  });
  expect(statSync(lockFile).mode & 0o777).toBe(0o600);
  lock.assertHeld();

  lock.release();
  lock.release();
  expect(existsSync(lockFile)).toBe(false);
  expect(storeLockHolder(lockFile)).toBeNull();
});

test("a second command waits for the first, then gives up", async () => {
  const lockFile = lockPath();
  const first = await acquire(lockFile, { hostname: "this-host" });

  const refused = acquire(lockFile, { waitMs: 120 }).catch(
    (error: unknown) => error,
  );
  expect(await refused).toBeInstanceOf(StoreBusyError);
  expect(await refused).toHaveProperty(
    "message",
    `Another tearleads command (process ${process.pid} on this-host) is using this account's local data. Wait for it to finish, then try again.`,
  );

  const waiting = acquire(lockFile, { waitMs: 5_000 });
  setTimeout(() => first.release(), 100);
  const second = await waiting;
  second.assertHeld();
  expect(storeLockHolder(lockFile)?.pid).toBe(process.pid);
});

test("the lock of a command that exited on this host is taken over", async () => {
  const lockFile = lockPath();
  writeForeignLock(lockFile, { pid: 4242 });

  const probed: number[] = [];
  const lock = await acquire(lockFile, {
    hostname: "this-host",
    isProcessAlive: (pid) => {
      probed.push(pid);
      return false;
    },
    waitMs: 0,
  });

  lock.assertHeld();
  expect(probed).toContain(4242);
  expect(storeLockHolder(lockFile)?.token).not.toBe("foreign");
  expect(existsSync(`${lockFile}.takeover`)).toBe(false);
});

test("a live holder keeps its lock", async () => {
  const lockFile = lockPath();
  writeForeignLock(lockFile, { pid: 4242 });

  await expect(
    acquire(lockFile, {
      hostname: "this-host",
      isProcessAlive: () => true,
      waitMs: 60,
    }),
  ).rejects.toBeInstanceOf(StoreBusyError);
  // A process id says nothing about a holder on another machine.
  writeForeignLock(lockFile, { hostname: "other-host" });
  await expect(
    acquire(lockFile, {
      hostname: "this-host",
      isProcessAlive: () => false,
      waitMs: 60,
    }),
  ).rejects.toBeInstanceOf(StoreBusyError);
  expect(storeLockHolder(lockFile)?.token).toBe("foreign");
});

test("a lock whose heartbeat stopped is taken over", async () => {
  const lockFile = lockPath();
  writeForeignLock(lockFile, { hostname: "other-host" }, 60_000);
  const lock = await acquire(lockFile, {
    isProcessAlive: () => true,
    waitMs: 0,
  });
  lock.assertHeld();
  lock.release();

  // A file that is not a lock of ours is waited on like any other, then
  // replaced once it has gone unrenewed.
  writeFileSync(lockFile, "");
  await expect(acquire(lockFile, { waitMs: 60 })).rejects.toBeInstanceOf(
    StoreBusyError,
  );
  expect(readFileSync(lockFile, "utf8")).toBe("");
  const old = new Date(Date.now() - 60_000);
  utimesSync(lockFile, old, old);
  (await acquire(lockFile, { waitMs: 0 })).assertHeld();
});

test("a holder renews its heartbeat", async () => {
  const lockFile = lockPath();
  await acquire(lockFile, { heartbeatMs: 10 });
  const old = new Date(Date.now() - 60_000);
  utimesSync(lockFile, old, old);

  await Bun.sleep(80);
  expect(Date.now() - statSync(lockFile).mtimeMs).toBeLessThan(5_000);
});

test("a busy holder renews its heartbeat without its timer", async () => {
  const lockFile = lockPath();
  const lock = await acquire(lockFile, { heartbeatMs: 30 });
  const old = new Date(Date.now() - 60_000);
  utimesSync(lockFile, old, old);

  // Blocking the thread stands for a long run of statements: no timer runs,
  // and the check before each write is what keeps the heartbeat fresh.
  Bun.sleepSync(60);
  lock.assertHeld();
  expect(Date.now() - statSync(lockFile).mtimeMs).toBeLessThan(5_000);
});

test("a holder that lost its lock stops and leaves the new holder's", async () => {
  const lockFile = lockPath();
  const lock = await acquire(lockFile);
  lock.assertHeld();
  // No heartbeat has run, as in a process resumed after a long suspension:
  // the check before its next write is what notices.
  writeForeignLock(lockFile, { hostname: "other-host" });

  expect(() => lock.assertHeld()).toThrow(
    "This command lost its hold on the account's local data",
  );
  lock.release();
  expect(storeLockHolder(lockFile)?.token).toBe("foreign");
});

test("a holder whose lock file vanished stops without crashing", async () => {
  const lockFile = lockPath();
  const lock = await acquire(lockFile, { heartbeatMs: 10 });
  rmSync(lockFile);

  // The heartbeat runs against the missing file and must not throw.
  await Bun.sleep(60);
  expect(() => lock.assertHeld()).toThrow(
    "This command lost its hold on the account's local data",
  );
  lock.release();
  expect(existsSync(lockFile)).toBe(false);
});

test("a lock the next command would take over has no live holder", async () => {
  const lockFile = lockPath();
  writeForeignLock(lockFile, { pid: 4242 });
  const probe = { hostname: "this-host", isProcessAlive: () => true };
  expect(storeLockHolder(lockFile, probe)?.pid).toBe(4242);

  // Its process exited, or its heartbeat stopped.
  expect(
    storeLockHolder(lockFile, { ...probe, isProcessAlive: () => false }),
  ).toBeNull();
  writeForeignLock(lockFile, { hostname: "other-host" }, 60_000);
  expect(storeLockHolder(lockFile, probe)).toBeNull();
});

test("commands in separate processes take turns", async () => {
  const lockFile = lockPath();
  const counterFile = `${lockFile}.counter`;
  writeFileSync(counterFile, "0");
  // Each process reads the counter, pauses, and writes it back one higher:
  // without the lock, overlapping processes lose each other's updates.
  const script = `
    import { readFileSync, writeFileSync } from "node:fs";
    import { acquireStoreLock } from ${JSON.stringify(join(import.meta.dir, "storageLock.ts"))};
    const lock = await acquireStoreLock(${JSON.stringify(lockFile)});
    const count = Number(readFileSync(${JSON.stringify(counterFile)}, "utf8"));
    await Bun.sleep(40);
    writeFileSync(${JSON.stringify(counterFile)}, String(count + 1));
    lock.release();
  `;
  const processes = Array.from({ length: 6 }, () =>
    Bun.spawn([process.execPath, "-e", script], {
      stderr: "inherit",
      stdout: "inherit",
    }),
  );

  expect(await Promise.all(processes.map((child) => child.exited))).toEqual(
    processes.map(() => 0),
  );
  expect(readFileSync(counterFile, "utf8")).toBe("6");
  expect(existsSync(lockFile)).toBe(false);
});
