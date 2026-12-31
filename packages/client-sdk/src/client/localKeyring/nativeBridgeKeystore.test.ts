import { expect, test } from "bun:test";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  createLocalKeyring,
  createMemoryLocalKeyringManifestStore,
  createNativeBridgeWrappingKeyKeystore,
  type LocalKeyringManifest,
  type LocalKeyringScope,
  type NativeBridgeKeystoreTransport,
} from "./index";
import { createPinCodeWrappingKeyKeystore } from "./localKeyringPinCode";
import { parsePinCodeWrappingKeyId } from "./localKeyringPinCodeSupport";

const SCOPE: LocalKeyringScope = {
  accountId: "user-native-1",
  namespace: "tearleads-native",
  signingFingerprint: "signing-fp-native-1",
};

function createMemoryBridgeTransport(provider: string): {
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

test("native bridge keystore wraps, reloads, and deletes sessions directly", async () => {
  const { keys, transport } = createMemoryBridgeTransport(
    "electrobun-os-keychain",
  );
  const manifestStore = createMemoryLocalKeyringManifestStore();

  const keyring = createLocalKeyring({
    keystore: createNativeBridgeWrappingKeyKeystore({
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

  const reloaded = await keyring.loadSession(SCOPE);
  expect(reloaded?.sqliteKey).toBe(created.sqliteKey);
  expect(reloaded?.blobStoreKey).toEqual(created.blobStoreKey);

  await keyring.deleteSession(SCOPE);
  expect(keys.size).toBe(0);
  expect(await keyring.loadSession(SCOPE)).toBeNull();
  keyring.close?.();
});

test("native bridge keystore composes with PIN wrapping", async () => {
  const manifestStore = createMemoryLocalKeyringManifestStore();
  const { transport } = createMemoryBridgeTransport("ios-keychain");
  const makePinNativeKeystore = (pinCode: string) =>
    createPinCodeWrappingKeyKeystore({
      innerKeystore: createNativeBridgeWrappingKeyKeystore({
        provider: "ios-keychain",
        transport,
      }),
      kdfIterations: 1_000,
      pinCode,
    });

  const createdKeyring = createLocalKeyring({
    keystore: makePinNativeKeystore("842196"),
    manifestStore,
  });
  const created = await createdKeyring.getOrCreateSession(SCOPE);
  createdKeyring.close?.();

  const persisted = await manifestStore.loadManifest(SCOPE);
  expect(persisted?.rootKeyEnvelope.provider).toBe("pin-code");
  const meta = parsePinCodeWrappingKeyId(
    persisted?.rootKeyEnvelope.keyId ?? "",
  );
  expect(meta.innerProvider).toBe("ios-keychain");

  const reopenedKeyring = createLocalKeyring({
    keystore: makePinNativeKeystore("842196"),
    manifestStore,
  });
  const reopened = await reopenedKeyring.loadSession(SCOPE);
  expect(reopened?.sqliteKey).toBe(created.sqliteKey);
  expect(reopened?.blobStoreKey).toEqual(created.blobStoreKey);
  reopenedKeyring.close?.();
});

test("native bridge keystore rejects manifests wrapped under a different provider", async () => {
  const manifestStore = createMemoryLocalKeyringManifestStore();
  const otherBridge = createMemoryBridgeTransport("other-provider");
  const otherKeyring = createLocalKeyring({
    keystore: createNativeBridgeWrappingKeyKeystore({
      provider: "other-provider",
      transport: otherBridge.transport,
    }),
    manifestStore,
  });
  await otherKeyring.getOrCreateSession(SCOPE);
  otherKeyring.close?.();

  const nativeKeyring = createLocalKeyring({
    keystore: createNativeBridgeWrappingKeyKeystore({
      provider: "electrobun-os-keychain",
      transport: otherBridge.transport,
    }),
    manifestStore,
  });
  await expect(nativeKeyring.loadSession(SCOPE)).rejects.toThrow(
    "Wrapped local secret provider is unsupported.",
  );
  nativeKeyring.close?.();
});

test("deleteSession removes manifest and wrapping key even if loadManifest would fail", async () => {
  const { keys, transport } = createMemoryBridgeTransport(
    "electrobun-os-keychain",
  );
  const keystore = createNativeBridgeWrappingKeyKeystore({
    provider: "electrobun-os-keychain",
    transport,
  });
  await keystore.getOrCreateWrappingKey(SCOPE);
  expect(keys.size).toBe(1);

  let deleted = false;
  const corruptManifestStore = {
    async createManifestIfAbsent(manifest: LocalKeyringManifest) {
      return { created: true, manifest };
    },
    async deleteManifest() {
      deleted = true;
    },
    async loadManifest() {
      throw new Error("Corrupt local keyring manifest JSON.");
    },
    async saveManifest() {},
  };
  const keyring = createLocalKeyring({
    keystore,
    manifestStore: corruptManifestStore,
  });
  await keyring.deleteSession(SCOPE);
  expect(deleted).toBe(true);
  expect(keys.size).toBe(0);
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
