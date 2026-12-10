import { describe, expect, test } from "bun:test";
import {
  createLocalKeyring,
  createMemoryLocalKeyringManifestStore,
  createPinCodeBrowserLocalKeyring,
  createPinCodeWrappingKeyKeystore,
  createWebViewLocalKeyring,
} from "@tearleads/client-sdk";
import {
  createElectrobunHeadlessCryptoKeyKeystore,
  resolveElectrobunKeyringHostOptions,
} from "./electrobunNativeKeystore";
import type { ElectrobunNativeBridgeClient } from "./nativeBridgeClient";

function createMultiDbFakeIndexedDb(): {
  readonly indexedDB: IDBFactory;
  readonly openedDatabases: string[];
  readonly recordCountFor: (dbName: string) => number;
} {
  const dbs = new Map<string, Map<string, Map<string, unknown>>>();
  const openedDatabases: string[] = [];

  const ensureStore = (dbName: string, storeName: string) => {
    let dbStores = dbs.get(dbName);
    if (!dbStores) {
      dbStores = new Map();
      dbs.set(dbName, dbStores);
    }
    let map = dbStores.get(storeName);
    if (!map) {
      map = new Map();
      dbStores.set(storeName, map);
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

  const indexedDB = {
    open(dbName: string) {
      openedDatabases.push(dbName);
      const db = {
        close() {},
        createObjectStore(storeName: string) {
          ensureStore(dbName, storeName);
          return {};
        },
        objectStoreNames: {
          contains: (storeName: string) =>
            dbs.get(dbName)?.has(storeName) ?? false,
        },
        transaction(storeName: string) {
          const map = ensureStore(dbName, storeName);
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
                  if (map.has(key)) {
                    throw Object.assign(new Error("exists"), {
                      name: "ConstraintError",
                    });
                  }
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

  return {
    indexedDB,
    openedDatabases,
    recordCountFor(dbName: string) {
      const dbStores = dbs.get(dbName);
      if (!dbStores) return 0;
      return [...dbStores.values()].reduce((sum, map) => sum + map.size, 0);
    },
  };
}

describe("Electrobun headless Linux keystore & boot wiring", () => {
  test("upgrades pre-existing headless Linux raw-bytes manifests (plain and PIN-locked) onto non-extractable CryptoKey", async () => {
    const fakeIdb = createMultiDbFakeIndexedDb();
    const manifestStore = createMemoryLocalKeyringManifestStore();
    const plainScope = { namespace: "tearleads.headless-plain" };
    const pinScope = { namespace: "tearleads.headless-pin" };

    // Pre-upgrade headless Linux install wrote raw-bytes into tearleads-local-keyring.
    const legacyPlain = createWebViewLocalKeyring({
      indexedDB: fakeIdb.indexedDB,
      manifestStore,
    });
    const beforePlain = await legacyPlain.getOrCreateSession(plainScope);
    expect(beforePlain.manifest.rootKeyEnvelope.provider).toBe(
      "browser-indexeddb",
    );
    legacyPlain.close?.();

    const legacyPin = createPinCodeBrowserLocalKeyring({
      indexedDB: fakeIdb.indexedDB,
      kdfIterations: 1_000,
      keyMaterialStorage: "raw-bytes",
      manifestStore,
      pinCode: "574839",
    });
    const beforePin = await legacyPin.getOrCreateSession(pinScope);
    expect(beforePin.manifest.rootKeyEnvelope.provider).toBe("pin-code");
    legacyPin.close?.();
    expect(fakeIdb.recordCountFor("tearleads-local-keyring")).toBe(2);

    // Post-upgrade headless Linux opens plain manifest -> migrates to CryptoKey.
    const upgradedPlain = createLocalKeyring({
      keystore: createElectrobunHeadlessCryptoKeyKeystore({
        indexedDB: fakeIdb.indexedDB,
      }),
      manifestStore,
    });
    const migratedPlain = await upgradedPlain.loadSession(plainScope);
    expect(migratedPlain?.sqliteKey).toBe(beforePlain.sqliteKey);
    expect(migratedPlain?.blobStoreKey).toEqual(beforePlain.blobStoreKey);
    expect(migratedPlain?.manifest.rootKeyEnvelope.provider).toBe(
      "electrobun-indexeddb-cryptokey",
    );
    upgradedPlain.close?.();

    // Post-upgrade headless Linux unlocks PIN manifest -> migrates inner key to CryptoKey.
    const upgradedPin = createLocalKeyring({
      keystore: createPinCodeWrappingKeyKeystore({
        innerKeystore: createElectrobunHeadlessCryptoKeyKeystore({
          indexedDB: fakeIdb.indexedDB,
        }),
        kdfIterations: 1_000,
        pinCode: "574839",
      }),
      manifestStore,
    });
    const migratedPin = await upgradedPin.loadSession(pinScope);
    expect(migratedPin?.sqliteKey).toBe(beforePin.sqliteKey);
    expect(migratedPin?.blobStoreKey).toEqual(beforePin.blobStoreKey);
    upgradedPin.close?.();

    // Legacy raw-bytes records were removed; new CryptoKey records exist.
    expect(fakeIdb.recordCountFor("tearleads-local-keyring")).toBe(0);
    expect(fakeIdb.recordCountFor("tearleads-local-keyring-cryptokey")).toBe(2);

    beforePlain.dispose();
    beforePin.dispose();
    migratedPlain?.dispose();
    migratedPin?.dispose();
  });

  test("fresh headless Linux installs never open the legacy raw-bytes database", async () => {
    const fakeIdb = createMultiDbFakeIndexedDb();
    const manifestStore = createMemoryLocalKeyringManifestStore();
    const keyring = createLocalKeyring({
      keystore: createElectrobunHeadlessCryptoKeyKeystore({
        indexedDB: fakeIdb.indexedDB,
      }),
      manifestStore,
    });
    const session = await keyring.getOrCreateSession({
      namespace: "tearleads.fresh-headless",
    });
    expect(session.manifest.rootKeyEnvelope.provider).toBe(
      "electrobun-indexeddb-cryptokey",
    );
    expect(fakeIdb.openedDatabases).not.toContain("tearleads-local-keyring");
    session.dispose();
    keyring.close?.();
  });

  test("resolveElectrobunKeyringHostOptions wires OS keychain, headless Linux CryptoKey, and dev worker fallback", () => {
    const bridge = {} as ElectrobunNativeBridgeClient;
    const fakeIdb = createMultiDbFakeIndexedDb();
    const originalIndexedDB = globalThis.indexedDB;
    const hadIndexedDB = "indexedDB" in globalThis;
    Reflect.set(globalThis, "indexedDB", fakeIdb.indexedDB);

    try {
      const osKeychain = resolveElectrobunKeyringHostOptions({
        bridgeClient: bridge,
        useNativeKeystore: true,
        useNativeStorage: true,
      });
      expect(osKeychain.localKeyringKeyMaterialStorage).toBeUndefined();
      expect(osKeychain.createWrappingKeyKeystore?.().provider).toBe(
        "electrobun-os-keychain",
      );

      const headlessLinux = resolveElectrobunKeyringHostOptions({
        bridgeClient: bridge,
        useNativeKeystore: false,
        useNativeStorage: true,
      });
      expect(headlessLinux.localKeyringKeyMaterialStorage).toBeUndefined();
      expect(headlessLinux.createWrappingKeyKeystore?.().provider).toBe(
        "electrobun-indexeddb-cryptokey",
      );

      const devFallback = resolveElectrobunKeyringHostOptions({
        bridgeClient: null,
        useNativeKeystore: false,
        useNativeStorage: false,
      });
      expect(devFallback.createWrappingKeyKeystore).toBeUndefined();
      expect(devFallback.localKeyringKeyMaterialStorage).toBe("raw-bytes");
    } finally {
      if (hadIndexedDB) {
        Reflect.set(globalThis, "indexedDB", originalIndexedDB);
      } else {
        Reflect.deleteProperty(globalThis, "indexedDB");
      }
    }
  });
});
