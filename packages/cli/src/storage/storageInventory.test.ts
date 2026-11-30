import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearIdentityStore,
  clearStores,
  removeStoreContents,
  summarizeStores,
} from "./storageInventory";
import {
  acquireStoreLock,
  StoreBusyError,
  type StoreLock,
} from "./storageLock";
import { listStores, targetDirectory } from "./storagePaths";

const FINGERPRINT_A = "a".repeat(64);
const FINGERPRINT_B = "b".repeat(64);

const created: string[] = [];
function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "tearleads-cli-inventory-"));
  created.push(directory);
  return directory;
}

/** A store as a command would leave it: a database and some blobs. */
function writeStore(
  dataDir: string,
  fingerprint: string,
  blobs: readonly string[] = [],
): string {
  const directory = join(targetDirectory(dataDir, "production"), fingerprint);
  mkdirSync(join(directory, "blobs"), { recursive: true });
  writeFileSync(join(directory, "state.db"), "x".repeat(2048));
  blobs.forEach((blob, index) => {
    writeFileSync(join(directory, "blobs", `${index}.blob`), blob);
  });
  return directory;
}

afterEach(() => {
  for (const directory of created.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("a summary sizes each store and names a command using it", async () => {
  const dataDir = temporaryDirectory();
  expect(summarizeStores(dataDir, "production")).toEqual([]);

  const first = writeStore(dataDir, FINGERPRINT_A, ["12345", "1234567"]);
  // Neither a folder nor a link among the blobs is one, or is followed.
  mkdirSync(join(first, "blobs", "folder"));
  symlinkSync(join(first, "state.db"), join(first, "blobs", "linked.blob"));
  const empty = join(targetDirectory(dataDir, "production"), FINGERPRINT_B);
  mkdirSync(empty, { recursive: true });
  const lock = await acquireStoreLock(join(empty, "lock"));

  try {
    expect(summarizeStores(dataDir, "production")).toEqual([
      {
        blobBytes: 12,
        blobCount: 2,
        databaseBytes: 2048,
        heldByPid: null,
        signingFingerprint: FINGERPRINT_A,
      },
      {
        blobBytes: 0,
        blobCount: 0,
        databaseBytes: null,
        heldByPid: process.pid,
        signingFingerprint: FINGERPRINT_B,
      },
    ]);
  } finally {
    lock.release();
  }
});

test("clearing removes a target's stores and nothing else", async () => {
  const dataDir = temporaryDirectory();
  const production = targetDirectory(dataDir, "production");
  writeStore(dataDir, FINGERPRINT_A, ["blob"]);
  writeStore(dataDir, FINGERPRINT_B);
  // Not stores: another target, a stray folder, and a link named like one.
  const staging = join(targetDirectory(dataDir, "staging"), FINGERPRINT_A);
  mkdirSync(staging, { recursive: true });
  mkdirSync(join(production, "notes"));
  const outside = temporaryDirectory();
  writeFileSync(join(outside, "keep.txt"), "keep");
  symlinkSync(outside, join(production, "c".repeat(64)));
  // A link inside a store is removed, not followed.
  symlinkSync(outside, join(production, FINGERPRINT_A, "blobs", "linked"));

  expect(await clearStores(dataDir, "production")).toBe(2);

  expect(existsSync(join(production, FINGERPRINT_A))).toBe(false);
  expect(existsSync(join(production, FINGERPRINT_B))).toBe(false);
  expect(existsSync(join(production, "notes"))).toBe(true);
  expect(existsSync(join(outside, "keep.txt"))).toBe(true);
  expect(existsSync(staging)).toBe(true);
  expect(await clearStores(dataDir, "production")).toBe(0);
});

test("two clears of one target at once both finish", async () => {
  const dataDir = temporaryDirectory();
  const directory = writeStore(dataDir, FINGERPRINT_A, ["blob"]);
  writeStore(dataDir, FINGERPRINT_B);

  // The second waits on each lock and then finds the folder already gone.
  expect(
    await Promise.all([
      clearStores(dataDir, "production"),
      clearStores(dataDir, "production"),
    ]),
  ).toEqual([2, 2]);
  expect(existsSync(directory)).toBe(false);
});

test("a marker left by a command that died does not keep a store", async () => {
  const dataDir = temporaryDirectory();
  const directory = writeStore(dataDir, FINGERPRINT_A);
  writeFileSync(join(directory, "lock.takeover"), "{}");

  expect(await clearStores(dataDir, "production")).toBe(1);
  expect(existsSync(directory)).toBe(false);
});

test("a clear that lost its lock stops before removing more", () => {
  const dataDir = temporaryDirectory();
  const directory = writeStore(dataDir, FINGERPRINT_A, ["blob"]);
  const [store] = listStores(dataDir, "production");
  if (!store) throw new Error("expected a store");
  // Held for the first removal only, as if the clear then stalled and
  // another command took the store.
  let checks = 0;
  const lock: StoreLock = {
    assertHeld() {
      checks += 1;
      if (checks > 1) throw new Error("lost the lock");
    },
    release() {},
  };

  expect(() => removeStoreContents(store, lock)).toThrow("lost the lock");
  expect(readdirSync(directory)).toHaveLength(1);
});

test("clearing the last store removes the empty target directory", async () => {
  const dataDir = temporaryDirectory();
  writeStore(dataDir, FINGERPRINT_A);

  expect(await clearStores(dataDir, "production")).toBe(1);
  expect(existsSync(targetDirectory(dataDir, "production"))).toBe(false);
  expect(existsSync(dataDir)).toBe(true);
});

test("a store another command is using is not cleared", async () => {
  const dataDir = temporaryDirectory();
  const directory = writeStore(dataDir, FINGERPRINT_A, ["blob"]);
  const lock = await acquireStoreLock(join(directory, "lock"));

  try {
    await expect(
      clearStores(dataDir, "production", { waitMs: 60 }),
    ).rejects.toBeInstanceOf(StoreBusyError);
    expect(existsSync(join(directory, "state.db"))).toBe(true);
    expect(existsSync(join(directory, "blobs", "0.blob"))).toBe(true);
    lock.assertHeld();
  } finally {
    lock.release();
  }
  expect(await clearStores(dataDir, "production")).toBe(1);
  expect(existsSync(directory)).toBe(false);
});

test("clearIdentityStore removes only the chosen identity and keeps sibling stores", async () => {
  const dataDir = temporaryDirectory();
  const dirA = writeStore(dataDir, FINGERPRINT_A, ["blob"]);
  const dirB = writeStore(dataDir, FINGERPRINT_B, ["other"]);

  expect(await clearIdentityStore(dataDir, "production", FINGERPRINT_A)).toBe(
    true,
  );
  expect(existsSync(dirA)).toBe(false);
  expect(existsSync(dirB)).toBe(true);
  // Clearing an already absent store returns false without touching siblings.
  expect(await clearIdentityStore(dataDir, "production", FINGERPRINT_A)).toBe(
    false,
  );
  expect(await clearIdentityStore(dataDir, "production", FINGERPRINT_B)).toBe(
    true,
  );
  expect(existsSync(targetDirectory(dataDir, "production"))).toBe(false);
});

test("clearIdentityStore refuses symlinked target directories and ignores symlinked identity paths", async () => {
  const dataDir = temporaryDirectory();
  const outside = temporaryDirectory();
  writeFileSync(join(outside, "keep.txt"), "keep");
  const production = targetDirectory(dataDir, "production");
  mkdirSync(production, { recursive: true });
  symlinkSync(outside, join(production, FINGERPRINT_A));

  expect(await clearIdentityStore(dataDir, "production", FINGERPRINT_A)).toBe(
    false,
  );
  expect(existsSync(join(outside, "keep.txt"))).toBe(true);

  symlinkSync(outside, targetDirectory(dataDir, "staging"));
  await expect(
    clearIdentityStore(dataDir, "staging", FINGERPRINT_A),
  ).rejects.toThrow(
    "is a symbolic link; local data must be in a real directory.",
  );
});
