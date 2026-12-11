import { describe, expect, test } from "bun:test";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  createLocalKeyring,
  createMemoryLocalKeyringManifestStore,
  createPinCodeWrappingKeyKeystore,
  createWebViewLocalKeyring,
} from "@tearleads/client-sdk";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  CAPACITOR_ANDROID_KEYSTORE_PROVIDER,
  CAPACITOR_IOS_KEYCHAIN_PROVIDER,
  type CapacitorNativeKeystoreProvider,
  createCapacitorNativeKeystore,
  resolveCapacitorKeyringHostOptions,
  resolveCapacitorKeystoreProvider,
} from "./capacitorNativeKeystore";
import type { TearleadsEnginePlugin } from "./tearleadsEnginePlugin";

function createInMemoryNativeKeystorePlugin(
  provider: CapacitorNativeKeystoreProvider,
): {
  readonly keys: Map<string, Uint8Array>;
  readonly plugin: TearleadsEnginePlugin;
} {
  const keys = new Map<string, Uint8Array>();
  const keyIdFor = (scopeHash: string) => `${provider}:v1:${scopeHash}`;

  const plugin = {
    async keystoreDelete({ scopeHash }: { readonly scopeHash: string }) {
      keys.delete(keyIdFor(scopeHash));
    },
    async keystoreEnsure({ scopeHash }: { readonly scopeHash: string }) {
      const keyId = keyIdFor(scopeHash);
      if (!keys.has(keyId)) {
        keys.set(keyId, new Uint8Array(randomBytes(32)));
      }
      return { keyId, provider };
    },
    async keystoreUnwrap({
      aadBase64,
      ciphertextBase64,
      ivBase64,
      keyId,
    }: {
      readonly aadBase64: string;
      readonly ciphertextBase64: string;
      readonly ivBase64: string;
      readonly keyId: string;
    }) {
      const key = keys.get(keyId);
      if (!key) {
        throw new Error("Wrapping key is unavailable.");
      }
      const ciphertext = base64ToBytes(ciphertextBase64);
      const body = ciphertext.subarray(0, ciphertext.byteLength - 16);
      const tag = ciphertext.subarray(ciphertext.byteLength - 16);
      const decipher = createDecipheriv(
        "aes-256-gcm",
        key,
        base64ToBytes(ivBase64),
      );
      decipher.setAAD(base64ToBytes(aadBase64));
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([
        decipher.update(body),
        decipher.final(),
      ]);
      return { plaintextBase64: bytesToBase64(new Uint8Array(plaintext)) };
    },
    async keystoreWrap({
      aadBase64,
      keyId,
      plaintextBase64,
    }: {
      readonly aadBase64: string;
      readonly keyId: string;
      readonly plaintextBase64: string;
    }) {
      const key = keys.get(keyId);
      if (!key) {
        throw new Error("Wrapping key is unavailable.");
      }
      const iv = new Uint8Array(randomBytes(12));
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(base64ToBytes(aadBase64));
      const body = Buffer.concat([
        cipher.update(base64ToBytes(plaintextBase64)),
        cipher.final(),
      ]);
      const tag = cipher.getAuthTag();
      const combined = new Uint8Array(body.byteLength + tag.byteLength);
      combined.set(body, 0);
      combined.set(tag, body.byteLength);
      return {
        algorithm: "aes-256-gcm",
        ciphertextBase64: bytesToBase64(combined),
        ivBase64: bytesToBase64(iv),
        keyId,
        provider,
      };
    },
  } as unknown as TearleadsEnginePlugin;

  return { keys, plugin };
}

describe("createCapacitorNativeKeystore", () => {
  test("resolves iOS and Android provider labels and rejects non-mobile platforms", () => {
    expect(resolveCapacitorKeystoreProvider("ios")).toBe(
      CAPACITOR_IOS_KEYCHAIN_PROVIDER,
    );
    expect(resolveCapacitorKeystoreProvider("android")).toBe(
      CAPACITOR_ANDROID_KEYSTORE_PROVIDER,
    );
    expect(() => resolveCapacitorKeystoreProvider("web")).toThrow(
      "unsupported",
    );
  });

  for (const provider of [
    CAPACITOR_IOS_KEYCHAIN_PROVIDER,
    CAPACITOR_ANDROID_KEYSTORE_PROVIDER,
  ] as const) {
    test(`roundtrips LocalKeyring + PIN locking over ${provider}`, async () => {
      const { keys, plugin } = createInMemoryNativeKeystorePlugin(provider);
      const scope = {
        accountId: "mobile-user-1",
        namespace: "tearleads.local-identity:default",
        signingFingerprint: "fp-mobile",
      };
      const manifestStore = createMemoryLocalKeyringManifestStore();
      const keystore = createCapacitorNativeKeystore(plugin, provider);
      const keyring = createLocalKeyring({ keystore, manifestStore });

      const session = await keyring.getOrCreateSession(scope);
      expect(session.manifest.rootKeyEnvelope.provider).toBe(provider);
      expect(keys.size).toBe(1);

      const reopened = await createLocalKeyring({
        keystore: createCapacitorNativeKeystore(plugin, provider),
        manifestStore,
      }).loadSession(scope);
      expect(reopened?.sqliteKey).toBe(session.sqliteKey);
      expect(reopened?.blobStoreKey).toEqual(session.blobStoreKey);

      // PIN locking composes cleanly over the native keystore.
      const pinManifestStore = createMemoryLocalKeyringManifestStore();
      const pinKeyring = createLocalKeyring({
        keystore: createPinCodeWrappingKeyKeystore({
          innerKeystore: createCapacitorNativeKeystore(plugin, provider),
          kdfIterations: 1000,
          pinCode: "824913",
        }),
        manifestStore: pinManifestStore,
      });
      const pinSession = await pinKeyring.getOrCreateSession(scope);
      expect(pinSession.manifest.rootKeyEnvelope.provider).toBe("pin-code");

      const wrongPinKeyring = createLocalKeyring({
        keystore: createPinCodeWrappingKeyKeystore({
          innerKeystore: createCapacitorNativeKeystore(plugin, provider),
          kdfIterations: 1000,
          pinCode: "111111",
        }),
        manifestStore: pinManifestStore,
      });
      await expect(wrongPinKeyring.loadSession(scope)).rejects.toThrow(
        "PIN code is incorrect",
      );

      const unlocked = await createLocalKeyring({
        keystore: createPinCodeWrappingKeyKeystore({
          innerKeystore: createCapacitorNativeKeystore(plugin, provider),
          kdfIterations: 1000,
          pinCode: "824913",
        }),
        manifestStore: pinManifestStore,
      }).loadSession(scope);
      expect(unlocked?.sqliteKey).toBe(pinSession.sqliteKey);

      // Context mismatch is rejected before hitting the native bridge.
      await expect(
        keystore.unwrapSecret({
          context: { purpose: "sqlite", scope: session.scope },
          envelope: session.manifest.rootKeyEnvelope,
        }),
      ).rejects.toThrow("context does not match");

      // Provider mismatch is rejected cleanly.
      const otherProvider =
        provider === CAPACITOR_IOS_KEYCHAIN_PROVIDER
          ? CAPACITOR_ANDROID_KEYSTORE_PROVIDER
          : CAPACITOR_IOS_KEYCHAIN_PROVIDER;
      await expect(
        createCapacitorNativeKeystore(plugin, otherProvider).unwrapSecret({
          context: session.manifest.rootKeyEnvelope.context,
          envelope: session.manifest.rootKeyEnvelope,
        }),
      ).rejects.toThrow("provider is unsupported");

      // Deleting the session deletes the wrapping key from the native keystore.
      await keyring.deleteSession(scope);
      expect(keys.size).toBe(0);

      session.dispose();
      reopened?.dispose();
      pinSession.dispose();
      unlocked?.dispose();
    });
  }

  test("migrates a pre-existing raw-bytes WebView manifest onto iOS Keychain and removes the legacy key", async () => {
    const stores = new Map<string, Map<string, unknown>>();
    const ensureStore = (name: string) => {
      let map = stores.get(name);
      if (!map) {
        map = new Map<string, unknown>();
        stores.set(name, map);
      }
      return map;
    };
    const makeReq = <T>(
      run: () => T,
      tx: {
        onabort: ((e: Event) => void) | null;
        oncomplete: ((e: Event) => void) | null;
      },
    ) => {
      const req: {
        error: unknown;
        onerror: ((e: Event) => void) | null;
        onsuccess: ((e: Event) => void) | null;
        result: T | undefined;
      } = {
        error: null,
        onerror: null,
        onsuccess: null,
        result: undefined,
      };
      queueMicrotask(() => {
        try {
          req.result = run();
          req.onsuccess?.({} as Event);
          tx.oncomplete?.({} as Event);
        } catch (err) {
          req.error = err;
          req.onerror?.({} as Event);
          tx.onabort?.({} as Event);
        }
      });
      return req as unknown as IDBRequest<T>;
    };
    const legacyIndexedDB = {
      open() {
        const db = {
          close() {},
          createObjectStore(storeName: string) {
            ensureStore(storeName);
            return {};
          },
          objectStoreNames: { contains: (s: string) => stores.has(s) },
          transaction(storeName: string) {
            const map = ensureStore(storeName);
            const tx = {
              abort() {},
              error: null as Error | null,
              onabort: null as ((e: Event) => void) | null,
              oncomplete: null as ((e: Event) => void) | null,
              onerror: null as ((e: Event) => void) | null,
              objectStore: () => ({
                add: (value: { readonly keyId?: unknown }) =>
                  makeReq(() => {
                    const key = String(value.keyId);
                    map.set(key, value);
                    return key;
                  }, tx),
                delete: (key: string) =>
                  makeReq(() => {
                    map.delete(key);
                  }, tx),
                get: (key: string) => makeReq(() => map.get(key), tx),
              }),
            };
            return tx;
          },
        };
        const openReq: {
          onerror: ((e: Event) => void) | null;
          onsuccess: ((e: Event) => void) | null;
          onupgradeneeded: ((e: Event) => void) | null;
          result: typeof db;
        } = {
          onerror: null,
          onsuccess: null,
          onupgradeneeded: null,
          result: db,
        };
        queueMicrotask(() => {
          openReq.onupgradeneeded?.({} as Event);
          openReq.onsuccess?.({} as Event);
        });
        return openReq as unknown as IDBOpenDBRequest;
      },
    } as unknown as IDBFactory;

    const manifestStore = createMemoryLocalKeyringManifestStore();
    const scope = { namespace: "tearleads.mobile-upgrade" };
    const legacyKeyring = createWebViewLocalKeyring({
      indexedDB: legacyIndexedDB,
      manifestStore,
    });
    const before = await legacyKeyring.getOrCreateSession(scope);
    expect(before.manifest.rootKeyEnvelope.provider).toBe("browser-indexeddb");
    legacyKeyring.close?.();

    const { keys, plugin } = createInMemoryNativeKeystorePlugin(
      CAPACITOR_IOS_KEYCHAIN_PROVIDER,
    );
    const upgraded = createLocalKeyring({
      keystore: createCapacitorNativeKeystore(
        plugin,
        CAPACITOR_IOS_KEYCHAIN_PROVIDER,
        { legacyIndexedDB },
      ),
      manifestStore,
    });
    const migrated = await upgraded.loadSession(scope);
    expect(migrated?.sqliteKey).toBe(before.sqliteKey);
    expect(migrated?.blobStoreKey).toEqual(before.blobStoreKey);
    expect(migrated?.manifest.rootKeyEnvelope.provider).toBe(
      CAPACITOR_IOS_KEYCHAIN_PROVIDER,
    );
    expect(keys.size).toBe(1);
    const remainingLegacyRecords = [...stores.values()].reduce(
      (sum, map) => sum + map.size,
      0,
    );
    expect(remainingLegacyRecords).toBe(0);
    before.dispose();
    migrated?.dispose();
    upgraded.close?.();
  });

  test("resolveCapacitorKeyringHostOptions wires native keystore, webview-pinned raw-bytes fallback, and browser dev defaults", () => {
    const { plugin } = createInMemoryNativeKeystorePlugin(
      CAPACITOR_IOS_KEYCHAIN_PROVIDER,
    );

    // Native mobile with nativeKeystore capability uses OS keystore without raw-bytes.
    const iosNative = resolveCapacitorKeyringHostOptions({
      isNativePlatform: true,
      platform: "ios",
      plugin,
      useNativeKeystore: true,
    });
    expect(typeof iosNative.createWrappingKeyKeystore).toBe("function");
    expect(iosNative.localKeyringKeyMaterialStorage).toBeUndefined();
    expect(iosNative.createWrappingKeyKeystore?.().provider).toBe(
      CAPACITOR_IOS_KEYCHAIN_PROVIDER,
    );

    const androidNative = resolveCapacitorKeyringHostOptions({
      isNativePlatform: true,
      platform: "android",
      plugin,
      useNativeKeystore: true,
    });
    expect(androidNative.createWrappingKeyKeystore?.().provider).toBe(
      CAPACITOR_ANDROID_KEYSTORE_PROVIDER,
    );
    expect(androidNative.localKeyringKeyMaterialStorage).toBeUndefined();

    // Legacy "webview"-pinned mobile device (or older binary without nativeKeystore)
    // retains raw-bytes so iOS WKWebView never crashes with DataCloneError.
    const webviewPinned = resolveCapacitorKeyringHostOptions({
      isNativePlatform: true,
      platform: "ios",
      plugin,
      useNativeKeystore: false,
    });
    expect(webviewPinned.createWrappingKeyKeystore).toBeUndefined();
    expect(webviewPinned.localKeyringKeyMaterialStorage).toBe("raw-bytes");

    // Non-native browser dev shell uses standard non-extractable CryptoKey IndexedDB.
    const browserDev = resolveCapacitorKeyringHostOptions({
      isNativePlatform: false,
      platform: "web",
      plugin,
      useNativeKeystore: false,
    });
    expect(browserDev).toEqual({});
  });
});
