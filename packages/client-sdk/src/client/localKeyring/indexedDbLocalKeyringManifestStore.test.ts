import { expect, test } from "bun:test";
import { createFakeIndexedDb } from "../../../test/helpers/data/localKeyringFakes";
import {
  createBrowserLocalKeyring,
  createIndexedDbLocalKeyringManifestStore,
  createLocalKeyring,
  createMemoryWrappingKeyKeystore,
  type LocalKeyringScope,
} from "./index";

const scope: LocalKeyringScope = {
  accountId: "user-1",
  namespace: "tearleads.sqlite",
  signingFingerprint: "fp-1",
};

test("loading or deleting a missing manifest is a no-op", async () => {
  const store = createIndexedDbLocalKeyringManifestStore({
    indexedDB: createFakeIndexedDb(),
  });

  expect(await store.loadManifest(scope)).toBeNull();
  await store.deleteManifest(scope); // must not throw
  expect(await store.loadManifest(scope)).toBeNull();
});

test("a keyring persists and re-derives its key through the IndexedDB manifest store", async () => {
  const indexedDB = createFakeIndexedDb();
  // Shared keystore so the wrapping key survives across the two keyring instances.
  const keystore = createMemoryWrappingKeyKeystore();

  const first = createLocalKeyring({
    keystore,
    manifestStore: createIndexedDbLocalKeyringManifestStore({ indexedDB }),
  });
  const created = await first.getOrCreateSession(scope);
  const originalKey = created.sqliteKey;
  created.dispose();

  // A fresh keyring + fresh store over the SAME IndexedDB must reload the manifest
  // and derive the identical sqliteKey — the cross-session stability a persisted,
  // encrypted database depends on.
  const second = createLocalKeyring({
    keystore,
    manifestStore: createIndexedDbLocalKeyringManifestStore({ indexedDB }),
  });
  const reloaded = await second.loadSession(scope);
  expect(reloaded).not.toBeNull();
  expect(reloaded?.sqliteKey).toBe(originalKey);
  reloaded?.dispose();

  // Deleting the session removes the manifest.
  await second.deleteSession(scope);
  const third = createLocalKeyring({
    keystore,
    manifestStore: createIndexedDbLocalKeyringManifestStore({ indexedDB }),
  });
  expect(await third.loadSession(scope)).toBeNull();
});

test("concurrent browser keyrings sharing IndexedDB converge on one manifest and derived key", async () => {
  // Regression for the demo dual-pane (and two-tab) first-boot race: two
  // separate LocalKeyring instances share origin-wide scopes ("tearleads.sqlite"
  // / "tearleads.blob-store"). Both read null, wrap candidate root keys, and
  // race to persist. createManifestIfAbsent uses IndexedDB add() so the loser
  // reloads the winner's manifest instead of overwriting it and stranding the
  // winner's OPFS database with SQLITE_NOTADB on reload.
  const indexedDB = createFakeIndexedDb();
  const sharedScope: LocalKeyringScope = { namespace: "tearleads.sqlite" };
  const peer1 = createBrowserLocalKeyring({ indexedDB });
  const peer2 = createBrowserLocalKeyring({ indexedDB });

  const [session1, session2] = await Promise.all([
    peer1.getOrCreateSession(sharedScope),
    peer2.getOrCreateSession(sharedScope),
  ]);
  const reloaded = await createBrowserLocalKeyring({ indexedDB }).loadSession(
    sharedScope,
  );

  try {
    expect(session1.sqliteKey).toBe(session2.sqliteKey);
    expect(session1.blobStoreKey).toEqual(session2.blobStoreKey);
    expect(session1.manifest).toEqual(session2.manifest);
    expect(reloaded?.sqliteKey).toBe(session1.sqliteKey);
    expect(reloaded?.blobStoreKey).toEqual(session1.blobStoreKey);
  } finally {
    session1.dispose();
    session2.dispose();
    reloaded?.dispose();
  }
});
