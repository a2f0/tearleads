import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testContext } from "./cli.testUtils";
import {
  assertLabelAvailable,
  loadIdentityIndex,
  loadSavedIdentity,
  removeAllSavedIdentities,
  removeSavedIdentity,
  saveIdentity,
  switchActiveIdentity,
} from "./savedIdentities";
import { acquireStoreLock } from "./storage/storageLock";

const FP_A = `aaaa11112222${"a".repeat(52)}`;
const FP_B = `aaaa11113333${"b".repeat(52)}`;
const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";

const createdDirs: string[] = [];
function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "tearleads-cli-idtest-"));
  createdDirs.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of createdDirs.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("saving multiple identities preserves earlier keys, labels, and updates active", async () => {
  const { keyStore } = testContext();

  await saveIdentity(keyStore, "production", {
    label: "work",
    recoveryKey: "key a",
    signingFingerprint: FP_A,
    userId: USER_A,
  });
  await saveIdentity(keyStore, "production", {
    label: "personal",
    recoveryKey: "key b",
    signingFingerprint: FP_B,
    userId: USER_B,
  });

  // Re-saving A without --label keeps its existing label and makes it active.
  const updated = await saveIdentity(keyStore, "production", {
    recoveryKey: "key a",
    signingFingerprint: FP_A,
    userId: USER_A,
  });
  expect(updated).toEqual({
    label: "work",
    signingFingerprint: FP_A,
    userId: USER_A,
  });

  const index = await loadIdentityIndex(keyStore, "production");
  expect(index.active).toBe(FP_A);
  expect(index.identities).toHaveLength(2);
  expect(await keyStore.read("production", FP_A)).toBe("key a");
  expect(await keyStore.read("production", FP_B)).toBe("key b");

  // Another identity cannot take an existing label (case-insensitive).
  await expect(
    assertLabelAvailable(keyStore, "production", FP_B, "WORK"),
  ).rejects.toThrow('Label "WORK" is already used by identity aaaa11112222');
  // The same identity can change casing or rename its own label.
  await saveIdentity(keyStore, "production", {
    label: "Work-HQ",
    recoveryKey: "key a",
    signingFingerprint: FP_A,
    userId: USER_A,
  });
  expect(
    (await loadIdentityIndex(keyStore, "production")).identities[0]?.label,
  ).toBe("Work-HQ");
});

test("a failed index save rolls back a newly added recovery key", async () => {
  const { keyStore } = testContext();
  await saveIdentity(keyStore, "production", {
    recoveryKey: "key a",
    signingFingerprint: FP_A,
    userId: USER_A,
  });
  const failingStore = {
    ...keyStore,
    saveIndex: async () => {
      throw new Error("keychain write refused");
    },
  };

  // New identity: key is cleaned up when the index write fails.
  await expect(
    saveIdentity(failingStore, "production", {
      recoveryKey: "key b",
      signingFingerprint: FP_B,
      userId: USER_B,
    }),
  ).rejects.toThrow("keychain write refused");
  expect(await keyStore.read("production", FP_B)).toBeNull();

  // Existing identity: its key is NOT deleted when an index update fails.
  await expect(
    saveIdentity(failingStore, "production", {
      label: "renamed",
      recoveryKey: "key a",
      signingFingerprint: FP_A,
      userId: USER_A,
    }),
  ).rejects.toThrow("keychain write refused");
  expect(await keyStore.read("production", FP_A)).toBe("key a");
});

test("switching, loading, and removing identities keep state consistent", async () => {
  const { keyStore } = testContext();
  await saveIdentity(keyStore, "production", {
    label: "work",
    recoveryKey: "key a",
    signingFingerprint: FP_A,
    userId: USER_A,
  });
  await saveIdentity(keyStore, "production", {
    label: "personal",
    recoveryKey: "key b",
    signingFingerprint: FP_B,
    userId: USER_B,
  });

  // Switch active from personal to work, then repeat (idempotent).
  expect(await switchActiveIdentity(keyStore, "production", "work")).toEqual({
    changed: true,
    identity: { label: "work", signingFingerprint: FP_A, userId: USER_A },
  });
  expect(await switchActiveIdentity(keyStore, "production", "work")).toEqual({
    changed: false,
    identity: { label: "work", signingFingerprint: FP_A, userId: USER_A },
  });

  // Active loads work; selector loads personal without changing active.
  expect((await loadSavedIdentity(keyStore, "production")).recoveryKey).toBe(
    "key a",
  );
  expect(
    (await loadSavedIdentity(keyStore, "production", "personal")).recoveryKey,
  ).toBe("key b");
  expect((await loadIdentityIndex(keyStore, "production")).active).toBe(FP_A);

  // Removing active leaves no active identity until switched.
  const removedActive = await removeSavedIdentity(keyStore, "production");
  expect(removedActive).toEqual({
    identity: { label: "work", signingFingerprint: FP_A, userId: USER_A },
    keyRemoved: true,
    legacyRemoved: false,
    remainingCount: 1,
    status: "removed",
    wasActive: true,
  });
  await expect(loadSavedIdentity(keyStore, "production")).rejects.toThrow(
    "No active identity for production (1 saved identity).",
  );
  // Selector still loads the remaining identity.
  expect(
    (await loadSavedIdentity(keyStore, "production", "personal")).recoveryKey,
  ).toBe("key b");
  // Removing without selector fails when active is unset and others remain.
  await expect(removeSavedIdentity(keyStore, "production")).rejects.toThrow(
    "Pass an identity to log out, or use --all",
  );

  // Removing the last identity clears the index item too.
  expect(await removeSavedIdentity(keyStore, "production", "personal")).toEqual(
    {
      identity: { label: "personal", signingFingerprint: FP_B, userId: USER_B },
      keyRemoved: true,
      legacyRemoved: false,
      remainingCount: 0,
      status: "removed",
      wasActive: false,
    },
  );
  expect(keyStore.items.size).toBe(0);
  expect(keyStore.indexes.size).toBe(0);
});

test("missing recovery key and post-remove index failure report cleanly", async () => {
  const { keyStore } = testContext();
  await saveIdentity(keyStore, "production", {
    label: "work",
    recoveryKey: "key a",
    signingFingerprint: FP_A,
    userId: USER_A,
  });
  await saveIdentity(keyStore, "production", {
    label: "personal",
    recoveryKey: "key b",
    signingFingerprint: FP_B,
    userId: USER_B,
  });

  // Manually delete A's key item, leaving the index entry intact.
  await keyStore.remove("production", FP_A);
  await expect(
    loadSavedIdentity(keyStore, "production", "work"),
  ).rejects.toThrow(
    "The saved recovery key for aaaa11112222 (work) on production is missing from the Keychain.",
  );

  // If saveIndex fails after remove deleted B's key, the key stays deleted and the error propagates.
  const failingIndex = {
    ...keyStore,
    saveIndex: async () => {
      throw new Error("index write failed");
    },
  };
  await expect(
    removeSavedIdentity(failingIndex, "production", "personal"),
  ).rejects.toThrow("index write failed");
  expect(await keyStore.read("production", FP_B)).toBeNull();
});

test("removing the last saved identity also clears a coexisting legacy single-key item", async () => {
  const { keyStore } = testContext();
  // Upgrade scenario: legacy item already exists, user logs in under new format, then logs out.
  keyStore.legacyItems.set("production", "legacy single key");
  await saveIdentity(keyStore, "production", {
    label: "work",
    recoveryKey: "key a",
    signingFingerprint: FP_A,
    userId: USER_A,
  });
  await saveIdentity(keyStore, "production", {
    label: "personal",
    recoveryKey: "key b",
    signingFingerprint: FP_B,
    userId: USER_B,
  });

  // Removing one of two leaves the legacy item until the last identity goes.
  expect(await removeSavedIdentity(keyStore, "production", "work")).toEqual({
    identity: { label: "work", signingFingerprint: FP_A, userId: USER_A },
    keyRemoved: true,
    legacyRemoved: false,
    remainingCount: 1,
    status: "removed",
    wasActive: false,
  });
  expect(keyStore.legacyItems.has("production")).toBe(true);

  // Removing the last saved identity clears both the index and the legacy item.
  expect(await removeSavedIdentity(keyStore, "production")).toEqual({
    identity: { label: "personal", signingFingerprint: FP_B, userId: USER_B },
    keyRemoved: true,
    legacyRemoved: true,
    remainingCount: 0,
    status: "removed",
    wasActive: true,
  });
  expect(keyStore.items.size).toBe(0);
  expect(keyStore.indexes.size).toBe(0);
  expect(keyStore.legacyItems.size).toBe(0);
});

test("damaged indexes salvage discoverable keys on removeAllSavedIdentities while preserving newer versions", async () => {
  const dataDir = temporaryDirectory();
  const { keyStore } = testContext({ dataDir });

  // Single-identity logout on an empty index removes a legacy item.
  keyStore.legacyItems.set("production", "old single key");
  expect(await removeSavedIdentity(keyStore, "production")).toEqual({
    legacyRemoved: true,
    status: "none",
  });
  expect(keyStore.legacyItems.size).toBe(0);

  // Damaged index with FP_A embedded in payload, plus FP_B discoverable from local store dir.
  await keyStore.save("staging", FP_A, "key a");
  await keyStore.save("staging", FP_B, "key b");
  mkdirSync(join(dataDir, "staging", FP_B), { recursive: true });
  const damagedPayload = Buffer.from(`{"broken":"${FP_A}"`, "utf8").toString(
    "base64url",
  );
  await keyStore.saveIndex("staging", `v1.${damagedPayload}`);
  keyStore.legacyItems.set("staging", "old staging key");

  expect(
    await removeAllSavedIdentities(keyStore, "staging", { dataDir }),
  ).toEqual({
    legacyRemoved: true,
    salvagedKeys: 2,
    status: "damaged-index-cleared",
  });
  expect(keyStore.items.size).toBe(0);
  expect(keyStore.indexes.has("staging")).toBe(false);
  expect(keyStore.legacyItems.has("staging")).toBe(false);

  // A newer-version index is NOT silently deleted by removeAllSavedIdentities.
  await keyStore.saveIndex("staging", "v2.e30");
  await expect(removeAllSavedIdentities(keyStore, "staging")).rejects.toThrow(
    "written by a newer version of tearleads",
  );
  expect(keyStore.indexes.has("staging")).toBe(true);
});

test("removeAllSavedIdentities removes every key and rolls back index on partial error", async () => {
  const { keyStore } = testContext();
  await saveIdentity(keyStore, "staging", {
    recoveryKey: "key a",
    signingFingerprint: FP_A,
    userId: USER_A,
  });
  await saveIdentity(keyStore, "staging", {
    recoveryKey: "key b",
    signingFingerprint: FP_B,
    userId: USER_B,
  });
  keyStore.legacyItems.set("staging", "legacy staging key");

  // Fail removing the second key after the first succeeds.
  const flaky = {
    ...keyStore,
    remove: async (
      target: "production" | "staging" | "development",
      fp: string,
    ) => {
      if (fp === FP_B) throw new Error("keyring unavailable");
      return keyStore.remove(target, fp);
    },
  };
  await expect(removeAllSavedIdentities(flaky, "staging")).rejects.toThrow(
    "keyring unavailable",
  );
  // Index now reflects only the still-present key B.
  const remaining = await loadIdentityIndex(keyStore, "staging");
  expect(remaining.identities.map((e) => e.signingFingerprint)).toEqual([FP_B]);
  expect(remaining.active).toBe(FP_B);

  // Finishing with a working store removes the rest, the index, and the legacy key.
  expect(await removeAllSavedIdentities(keyStore, "staging")).toEqual({
    legacyRemoved: true,
    removedEntries: 1,
    removedKeys: 1,
    status: "removed",
  });
  expect(keyStore.items.size).toBe(0);
  expect(keyStore.indexes.size).toBe(0);
  expect(keyStore.legacyItems.size).toBe(0);
});

test("cross-process index lock serializes mutations and rejects contention with an accurate message", async () => {
  const dataDir = temporaryDirectory();
  const { keyStore } = testContext({ dataDir });

  // Hold the per-target index lock as another process would.
  const held = await acquireStoreLock(
    join(dataDir, ".production-identities.lock"),
  );
  try {
    await expect(
      saveIdentity(
        keyStore,
        "production",
        {
          label: "one",
          recoveryKey: "key a",
          signingFingerprint: FP_A,
          userId: USER_A,
        },
        { dataDir, waitMs: 60 },
      ),
    ).rejects.toThrow(
      "Another tearleads command is updating the saved identities for production. Wait for it to finish, then try again.",
    );
  } finally {
    held.release();
  }

  // Once released, concurrent saves preserve every identity and leave no files behind.
  const slowStore = {
    ...keyStore,
    readIndex: async (target: "production" | "staging" | "development") => {
      await Bun.sleep(15);
      return keyStore.readIndex(target);
    },
  };
  await Promise.all([
    saveIdentity(
      slowStore,
      "production",
      {
        label: "one",
        recoveryKey: "key a",
        signingFingerprint: FP_A,
        userId: USER_A,
      },
      { dataDir },
    ),
    saveIdentity(
      slowStore,
      "production",
      {
        label: "two",
        recoveryKey: "key b",
        signingFingerprint: FP_B,
        userId: USER_B,
      },
      { dataDir },
    ),
  ]);
  const index = await loadIdentityIndex(keyStore, "production");
  expect(
    index.identities.map((entry) => entry.signingFingerprint).sort(),
  ).toEqual([FP_A, FP_B]);
  expect(readdirSync(dataDir)).toEqual([]);
  expect(existsSync(join(dataDir, "production"))).toBe(false);
});

test("logout still removes Keychain keys when dataDir cannot hold a lock file", async () => {
  const root = temporaryDirectory();
  const notADir = join(root, "file-not-dir");
  writeFileSync(notADir, "occupied");
  const { keyStore } = testContext({ dataDir: notADir });
  await saveIdentity(keyStore, "production", {
    recoveryKey: "key a",
    signingFingerprint: FP_A,
    userId: USER_A,
  });

  expect(
    await removeSavedIdentity(keyStore, "production", undefined, {
      dataDir: notADir,
    }),
  ).toEqual({
    identity: { signingFingerprint: FP_A, userId: USER_A },
    keyRemoved: true,
    legacyRemoved: false,
    remainingCount: 0,
    status: "removed",
    wasActive: true,
  });
  expect(keyStore.items.size).toBe(0);
  expect(keyStore.indexes.size).toBe(0);
});
