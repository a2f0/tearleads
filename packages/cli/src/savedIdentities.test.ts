import { expect, test } from "bun:test";
import { testContext } from "./cli.testUtils";
import {
  assertLabelAvailable,
  decodeIdentityIndex,
  displayPrefixLength,
  encodeIdentityIndex,
  formatIdentityLine,
  formatIdentitySummary,
  loadIdentityIndex,
  loadSavedIdentity,
  normalizeIdentityLabel,
  removeAllSavedIdentities,
  removeSavedIdentity,
  resolveIdentitySelector,
  saveIdentity,
  switchActiveIdentity,
} from "./savedIdentities";

const FP_A = `aaaa11112222${"a".repeat(52)}`;
const FP_B = `aaaa11113333${"b".repeat(52)}`;
const FP_C = `cccc99998888${"c".repeat(52)}`;
const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const USER_C = "33333333-3333-4333-8333-333333333333";

test("label normalization trims valid labels and rejects invalid ones", () => {
  expect(normalizeIdentityLabel("  Work Account  ")).toBe("Work Account");
  expect(() => normalizeIdentityLabel("   ")).toThrow(
    "--label cannot be empty.",
  );
  expect(() => normalizeIdentityLabel("work\nprod")).toThrow(
    "--label cannot contain control characters.",
  );
  expect(() => normalizeIdentityLabel("a".repeat(65))).toThrow(
    "--label must be at most 64 characters.",
  );
  expect(() => normalizeIdentityLabel("A".repeat(64))).toThrow(
    "--label cannot be a 64-character hex fingerprint.",
  );
});

test("index encoding round-trips labels with spaces, quotes, and Unicode", () => {
  const index = {
    active: FP_A,
    identities: [
      { label: 'Work "HQ" Café', signingFingerprint: FP_A, userId: USER_A },
      { signingFingerprint: FP_B, userId: USER_B },
    ],
  };
  const encoded = encodeIdentityIndex(index);
  expect(encoded).toMatch(/^v1\.[A-Za-z0-9_-]+$/u);
  expect(decodeIdentityIndex(encoded, "production")).toEqual(index);
});

test("decodeIdentityIndex rejects future versions and damaged payloads", () => {
  expect(() => decodeIdentityIndex("v2.e30", "staging")).toThrow(
    "Saved identities for staging were written by a newer version of tearleads. Update tearleads to use them.",
  );
  for (const damaged of [
    "not-versioned",
    "v0.e30",
    "v1.not+base64url",
    `v1.${Buffer.from("not json").toString("base64url")}`,
    `v1.${Buffer.from(JSON.stringify({ active: FP_A, identities: [] })).toString("base64url")}`,
    `v1.${Buffer.from(
      JSON.stringify({
        active: FP_A,
        identities: [
          { label: "work", signingFingerprint: FP_A, userId: USER_A },
          { label: "WORK", signingFingerprint: FP_B, userId: USER_B },
        ],
      }),
    ).toString("base64url")}`,
    `v1.${Buffer.from(
      JSON.stringify({
        active: FP_A,
        identities: [
          { signingFingerprint: FP_A, userId: USER_A },
          { signingFingerprint: FP_A, userId: USER_B },
        ],
      }),
    ).toString("base64url")}`,
  ]) {
    expect(() => decodeIdentityIndex(damaged, "production")).toThrow(
      "Saved identities for production could not be read; the stored index is damaged.",
    );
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

test("selectors match exact labels and unique hex prefixes and reject ambiguity", () => {
  const index = {
    active: FP_A,
    identities: [
      { label: "work", signingFingerprint: FP_A, userId: USER_A },
      { label: "aaaa", signingFingerprint: FP_B, userId: USER_B },
      { signingFingerprint: FP_C, userId: USER_C },
    ],
  };

  // Exact label wins case-insensitively, even when it looks like hex.
  expect(
    resolveIdentitySelector(index, "WORK", "production").signingFingerprint,
  ).toBe(FP_A);
  expect(
    resolveIdentitySelector(index, "AAAA", "production").signingFingerprint,
  ).toBe(FP_B);
  // Longer hex prefix still reaches FP_A.
  expect(
    resolveIdentitySelector(index, "AAAA11112222", "production")
      .signingFingerprint,
  ).toBe(FP_A);
  // Ambiguous hex prefix lists matching identities.
  expect(() =>
    resolveIdentitySelector(index, "aaaa1111", "production"),
  ).toThrow("matches multiple saved identities on production");
  // Unknown selector reports cleanly.
  expect(() =>
    resolveIdentitySelector(index, "deadbeef", "production"),
  ).toThrow('No saved identity on production matches "deadbeef".');
});

test("displayPrefixLength expands when two fingerprints share 12 chars", () => {
  const fp1 = `${"a".repeat(14)}1${"0".repeat(49)}`;
  const fp2 = `${"a".repeat(14)}2${"0".repeat(49)}`;
  const identities = [
    { label: "one", signingFingerprint: fp1, userId: USER_A },
    { signingFingerprint: fp2, userId: USER_B },
  ];
  const [first, second] = identities;
  if (!first || !second) throw new Error("expected two identities");
  expect(displayPrefixLength(identities)).toBe(15);
  expect(formatIdentityLine(first, { active: true, prefixLength: 15 })).toBe(
    `* ${fp1.slice(0, 15)}  ${USER_A}  one`,
  );
  expect(formatIdentityLine(second, { active: false, prefixLength: 15 })).toBe(
    `  ${fp2.slice(0, 15)}  ${USER_B}`,
  );
  expect(formatIdentitySummary(first)).toBe(`${fp1.slice(0, 12)} (one)`);
  expect(formatIdentitySummary(second)).toBe(fp2.slice(0, 12));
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
      remainingCount: 0,
      status: "removed",
      wasActive: false,
    },
  );
  expect(keyStore.items.size).toBe(0);
  expect(keyStore.indexes.size).toBe(0);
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

  // Finishing with a working store removes the rest and deletes the index.
  expect(await removeAllSavedIdentities(keyStore, "staging")).toEqual({
    removedEntries: 1,
    removedKeys: 1,
  });
  expect(keyStore.items.size).toBe(0);
  expect(keyStore.indexes.size).toBe(0);
});
