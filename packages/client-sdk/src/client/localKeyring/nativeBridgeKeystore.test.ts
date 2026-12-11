import { expect, test } from "bun:test";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { createFakeIndexedDb } from "../../../test/helpers/data/localKeyringFakes";
import {
  createIndexedDbWrappingKeyKeystore,
  createLocalKeyring,
  createMemoryLocalKeyringManifestStore,
  createNativeBridgeWrappingKeyKeystore,
  createWebViewLocalKeyring,
  type LocalKeyringScope,
  type NativeBridgeKeystoreTransport,
} from "./index";
import {
  createPinCodeBrowserLocalKeyring,
  createPinCodeWrappingKeyKeystore,
} from "./localKeyringPinCode";
import { parsePinCodeWrappingKeyId } from "./localKeyringPinCodeSupport";

const SCOPE: LocalKeyringScope = {
  accountId: "user-migrate-1",
  namespace: "tearleads-native",
  signingFingerprint: "signing-fp-migrate-1",
};

function createMemoryBridgeTransport(
  provider: string,
  options?: {
    readonly failWrap?: boolean;
  },
): {
  readonly keys: Map<string, CryptoKey>;
  readonly transport: NativeBridgeKeystoreTransport;
} {
  const keys = new Map<string, CryptoKey>();
  const keyIdForScopeHash = (scopeHash: string) =>
    `${provider}:v1:${scopeHash}`;
  const transport: NativeBridgeKeystoreTransport = {
    async delete(scopeHash) {
      keys.delete(keyIdForScopeHash(scopeHash));
    },
    async ensure(scopeHash) {
      const keyId = keyIdForScopeHash(scopeHash);
      if (!keys.has(keyId)) {
        keys.set(
          keyId,
          await crypto.subtle.generateKey(
            { length: 256, name: "AES-GCM" },
            false,
            ["encrypt", "decrypt"],
          ),
        );
      }
      return { keyId, provider };
    },
    async unwrap({ aadBase64, ciphertextBase64, ivBase64, keyId }) {
      const key = keys.get(keyId);
      if (!key) {
        throw new Error(`Missing native key: ${keyId}`);
      }
      const plaintext = await crypto.subtle.decrypt(
        {
          additionalData: new Uint8Array(base64ToBytes(aadBase64)),
          iv: new Uint8Array(base64ToBytes(ivBase64)),
          name: "AES-GCM",
        },
        key,
        new Uint8Array(base64ToBytes(ciphertextBase64)),
      );
      return { plaintextBase64: bytesToBase64(new Uint8Array(plaintext)) };
    },
    async wrap({ aadBase64, keyId, plaintextBase64 }) {
      if (options?.failWrap) {
        throw new Error("Simulated OS keychain locked during wrap");
      }
      const key = keys.get(keyId);
      if (!key) {
        throw new Error(`Missing native key: ${keyId}`);
      }
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt(
        {
          additionalData: new Uint8Array(base64ToBytes(aadBase64)),
          iv,
          name: "AES-GCM",
        },
        key,
        new Uint8Array(base64ToBytes(plaintextBase64)),
      );
      return {
        algorithm: "aes-256-gcm",
        ciphertextBase64: bytesToBase64(new Uint8Array(ciphertext)),
        ivBase64: bytesToBase64(iv),
        keyId,
        provider,
      };
    },
  };
  return { keys, transport };
}

test("native bridge keystore never touches legacy fallback on fresh installs", async () => {
  const { keys, transport } = createMemoryBridgeTransport(
    "electrobun-os-keychain",
  );
  const manifestStore = createMemoryLocalKeyringManifestStore();
  let legacyFactoryCalls = 0;

  const keyring = createLocalKeyring({
    keystore: createNativeBridgeWrappingKeyKeystore({
      legacyKeystore: {
        create: () => {
          legacyFactoryCalls += 1;
          return createIndexedDbWrappingKeyKeystore({
            indexedDB: createFakeIndexedDb(),
            keyMaterialStorage: "raw-bytes",
          });
        },
        provider: "browser-indexeddb",
      },
      provider: "electrobun-os-keychain",
      transport,
    }),
    manifestStore,
  });

  const created = await keyring.getOrCreateSession(SCOPE);
  expect(created.manifest.rootKeyEnvelope.provider).toBe(
    "electrobun-os-keychain",
  );
  expect(keys.size).toBe(1);
  expect(legacyFactoryCalls).toBe(0);

  const reloaded = await keyring.loadSession(SCOPE);
  expect(reloaded?.sqliteKey).toBe(created.sqliteKey);
  expect(legacyFactoryCalls).toBe(0);
  keyring.close?.();
});

test("migrates a pre-existing raw-bytes browser-indexeddb manifest onto OS keychain and deletes the legacy key", async () => {
  const indexedDB = createFakeIndexedDb();
  const manifestStore = createMemoryLocalKeyringManifestStore();

  // Simulate a pre-upgrade desktop/mobile install using raw-bytes in IndexedDB.
  const legacyKeyring = createWebViewLocalKeyring({ indexedDB, manifestStore });
  const before = await legacyKeyring.getOrCreateSession(SCOPE);
  const legacyEnvelope = before.manifest.rootKeyEnvelope;
  expect(legacyEnvelope.provider).toBe("browser-indexeddb");
  legacyKeyring.close?.();

  // Upgrade to native OS keychain with lazy legacy migration.
  const { keys, transport } = createMemoryBridgeTransport(
    "electrobun-os-keychain",
  );
  let legacyFactoryCalls = 0;
  const makeNativeKeystore = () =>
    createNativeBridgeWrappingKeyKeystore({
      legacyKeystore: {
        create: () => {
          legacyFactoryCalls += 1;
          return createIndexedDbWrappingKeyKeystore({
            indexedDB,
            keyMaterialStorage: "raw-bytes",
          });
        },
        provider: "browser-indexeddb",
      },
      provider: "electrobun-os-keychain",
      transport,
    });

  const upgraded = createLocalKeyring({
    keystore: makeNativeKeystore(),
    manifestStore,
  });
  const migrated = await upgraded.loadSession(SCOPE);
  expect(migrated).not.toBeNull();
  expect(migrated?.sqliteKey).toBe(before.sqliteKey);
  expect(migrated?.blobStoreKey).toEqual(before.blobStoreKey);
  expect(migrated?.identityPersistenceKey).toEqual(
    before.identityPersistenceKey,
  );
  expect(migrated?.manifest.rootKeyEnvelope.provider).toBe(
    "electrobun-os-keychain",
  );
  expect(keys.size).toBe(1);
  expect(legacyFactoryCalls).toBe(1);
  upgraded.close?.();

  // Verify the persisted manifest now uses the OS keychain provider and the
  // old raw-bytes wrapping key was removed from IndexedDB.
  const persisted = await manifestStore.loadManifest(SCOPE);
  expect(persisted?.rootKeyEnvelope.provider).toBe("electrobun-os-keychain");

  const legacyCheck = createIndexedDbWrappingKeyKeystore({
    indexedDB,
    keyMaterialStorage: "raw-bytes",
  });
  await expect(
    legacyCheck.unwrapSecret({
      context: legacyEnvelope.context,
      envelope: legacyEnvelope,
    }),
  ).rejects.toThrow();
  legacyCheck.close?.();

  // Subsequent boots never touch the legacy fallback again.
  legacyFactoryCalls = 0;
  const nextBoot = createLocalKeyring({
    keystore: makeNativeKeystore(),
    manifestStore,
  });
  const reopened = await nextBoot.loadSession(SCOPE);
  expect(reopened?.sqliteKey).toBe(before.sqliteKey);
  expect(legacyFactoryCalls).toBe(0);
  nextBoot.close?.();
});

test("migrates a pre-existing PIN-locked raw-bytes manifest onto PIN + OS keychain on unlock", async () => {
  const indexedDB = createFakeIndexedDb();
  const manifestStore = createMemoryLocalKeyringManifestStore();

  const legacyPinKeyring = createPinCodeBrowserLocalKeyring({
    indexedDB,
    kdfIterations: 1_000,
    keyMaterialStorage: "raw-bytes",
    manifestStore,
    pinCode: "842196",
  });
  const before = await legacyPinKeyring.getOrCreateSession(SCOPE);
  const oldMeta = parsePinCodeWrappingKeyId(
    before.manifest.rootKeyEnvelope.keyId,
  );
  expect(oldMeta.innerProvider).toBe("browser-indexeddb");
  legacyPinKeyring.close?.();

  const { transport } = createMemoryBridgeTransport("ios-keychain");
  let legacyFactoryCalls = 0;
  const makePinNativeKeystore = (pinCode: string) =>
    createPinCodeWrappingKeyKeystore({
      innerKeystore: createNativeBridgeWrappingKeyKeystore({
        legacyKeystore: {
          create: () => {
            legacyFactoryCalls += 1;
            return createIndexedDbWrappingKeyKeystore({
              indexedDB,
              keyMaterialStorage: "raw-bytes",
            });
          },
          provider: "browser-indexeddb",
        },
        provider: "ios-keychain",
        transport,
      }),
      kdfIterations: 1_000,
      pinCode,
    });

  const upgraded = createLocalKeyring({
    keystore: makePinNativeKeystore("842196"),
    manifestStore,
  });
  const unlocked = await upgraded.loadSession(SCOPE);
  expect(unlocked).not.toBeNull();
  expect(unlocked?.sqliteKey).toBe(before.sqliteKey);
  expect(unlocked?.blobStoreKey).toEqual(before.blobStoreKey);
  expect(unlocked?.identityPersistenceKey).toEqual(
    before.identityPersistenceKey,
  );
  expect(legacyFactoryCalls).toBe(1);
  upgraded.close?.();

  const persisted = await manifestStore.loadManifest(SCOPE);
  expect(persisted?.rootKeyEnvelope.provider).toBe("pin-code");
  const newMeta = parsePinCodeWrappingKeyId(
    persisted?.rootKeyEnvelope.keyId ?? "",
  );
  expect(newMeta.innerProvider).toBe("ios-keychain");

  // Re-opening on the next boot unlocks with the same PIN without touching IDB.
  legacyFactoryCalls = 0;
  const nextBoot = createLocalKeyring({
    keystore: makePinNativeKeystore("842196"),
    manifestStore,
  });
  const reopened = await nextBoot.loadSession(SCOPE);
  expect(reopened?.sqliteKey).toBe(before.sqliteKey);
  expect(legacyFactoryCalls).toBe(0);
  nextBoot.close?.();
});

test("keeps legacy session accessible and preserves legacy key if native rewrap fails, retrying on next open", async () => {
  const indexedDB = createFakeIndexedDb();
  const manifestStore = createMemoryLocalKeyringManifestStore();

  const legacyKeyring = createWebViewLocalKeyring({ indexedDB, manifestStore });
  const before = await legacyKeyring.getOrCreateSession(SCOPE);
  legacyKeyring.close?.();

  const failingBridge = createMemoryBridgeTransport("android-keystore", {
    failWrap: true,
  });
  const failingKeyring = createLocalKeyring({
    keystore: createNativeBridgeWrappingKeyKeystore({
      legacyKeystore: {
        create: () =>
          createIndexedDbWrappingKeyKeystore({
            indexedDB,
            keyMaterialStorage: "raw-bytes",
          }),
        provider: "browser-indexeddb",
      },
      provider: "android-keystore",
      transport: failingBridge.transport,
    }),
    manifestStore,
  });

  // Even when the OS keystore fails to wrap, the already-unwrapped legacy
  // session still opens and preserves the legacy manifest and key for retry.
  const degraded = await failingKeyring.loadSession(SCOPE);
  expect(degraded?.sqliteKey).toBe(before.sqliteKey);
  expect(degraded?.blobStoreKey).toEqual(before.blobStoreKey);
  expect(degraded?.manifest.rootKeyEnvelope.provider).toBe("browser-indexeddb");
  failingKeyring.close?.();

  const persisted = await manifestStore.loadManifest(SCOPE);
  expect(persisted?.rootKeyEnvelope.provider).toBe("browser-indexeddb");

  // Once the OS keystore becomes healthy, the next open completes migration.
  const healthyBridge = createMemoryBridgeTransport("android-keystore");
  const retryKeyring = createLocalKeyring({
    keystore: createNativeBridgeWrappingKeyKeystore({
      legacyKeystore: {
        create: () =>
          createIndexedDbWrappingKeyKeystore({
            indexedDB,
            keyMaterialStorage: "raw-bytes",
          }),
        provider: "browser-indexeddb",
      },
      provider: "android-keystore",
      transport: healthyBridge.transport,
    }),
    manifestStore,
  });
  const migrated = await retryKeyring.loadSession(SCOPE);
  expect(migrated?.sqliteKey).toBe(before.sqliteKey);
  expect(migrated?.manifest.rootKeyEnvelope.provider).toBe("android-keystore");
  retryKeyring.close?.();
});

test("deleteSession still removes corrupt manifests when loadManifest throws", async () => {
  const { transport } = createMemoryBridgeTransport("electrobun-os-keychain");
  let deleted = false;
  const corruptManifestStore = {
    async deleteManifest() {
      deleted = true;
    },
    async loadManifest() {
      throw new Error("Corrupt local keyring manifest JSON.");
    },
    async saveManifest() {},
  };
  const keyring = createLocalKeyring({
    keystore: createNativeBridgeWrappingKeyKeystore({
      provider: "electrobun-os-keychain",
      transport,
    }),
    manifestStore: corruptManifestStore,
  });
  await keyring.deleteSession(SCOPE);
  expect(deleted).toBe(true);
  keyring.close?.();
});

test("wrapSecret rejects a native bridge response whose keyId mismatches handle.keyId", async () => {
  const { transport } = createMemoryBridgeTransport("ios-keychain");
  const keystore = createNativeBridgeWrappingKeyKeystore({
    provider: "ios-keychain",
    transport: {
      ...transport,
      async wrap(input) {
        const result = await transport.wrap(input);
        return { ...result, keyId: "ios-keychain:v1:wrong-key-id" };
      },
    },
  });
  const handle = await keystore.getOrCreateWrappingKey(SCOPE);
  await expect(
    keystore.wrapSecret({
      context: {
        purpose: "account-root",
        scope: {
          accountId: SCOPE.accountId ?? null,
          namespace: SCOPE.namespace,
          signingFingerprint: SCOPE.signingFingerprint ?? null,
        },
      },
      handle,
      plaintext: new Uint8Array(32),
    }),
  ).rejects.toThrow("Unexpected native keystore wrap response.");
});

test("concurrent openSession recovers if another instance finishes migrating and deletes the legacy key first", async () => {
  const indexedDB = createFakeIndexedDb();
  const manifestStore = createMemoryLocalKeyringManifestStore();
  const legacyKeyring = createWebViewLocalKeyring({ indexedDB, manifestStore });
  const before = await legacyKeyring.getOrCreateSession(SCOPE);
  legacyKeyring.close?.();

  const { transport } = createMemoryBridgeTransport("electrobun-os-keychain");
  const makeKeyring = () =>
    createLocalKeyring({
      keystore: createNativeBridgeWrappingKeyKeystore({
        legacyKeystore: {
          create: () =>
            createIndexedDbWrappingKeyKeystore({
              indexedDB,
              keyMaterialStorage: "raw-bytes",
            }),
          provider: "browser-indexeddb",
        },
        provider: "electrobun-os-keychain",
        transport,
      }),
      manifestStore,
    });

  // Two distinct keyring instances concurrently load the same unmigrated scope.
  const first = makeKeyring();
  const second = makeKeyring();
  const [s1, s2] = await Promise.all([
    first.loadSession(SCOPE),
    second.loadSession(SCOPE),
  ]);
  expect(s1?.sqliteKey).toBe(before.sqliteKey);
  expect(s2?.sqliteKey).toBe(before.sqliteKey);
  first.close?.();
  second.close?.();
});
