import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLazyEncryptedBlobStore,
  createLocalKeyring,
  createMemoryLocalKeyringManifestStore,
  createWebViewLocalKeyring,
} from "@tearleads/client-sdk";
import {
  isNativeLibraryAvailable,
  type NativeKeychainBackend,
} from "@tearleads/core/native";
import { NativeBlobManager } from "./nativeBlobManager";
import { createNativeBridgeToken } from "./nativeBridgeAuth";
import { createNativeBridgeHandler } from "./nativeBridgeHandler";
import {
  ELECTROBUN_NATIVE_ENGINE_PATH,
  ELECTROBUN_NATIVE_KEYSTORE_ENSURE_PATH,
  ELECTROBUN_NATIVE_SQLITE_PATH,
} from "./nativeBridgeProtocol";
import { NativeEngineManager } from "./nativeEngineManager";
import {
  ELECTROBUN_KEYSTORE_STATE_FILE,
  NativeKeystoreManager,
} from "./nativeKeystoreManager";
import { NativeSqliteManager } from "./nativeSqliteManager";
import { createElectrobunNativeBlobStore } from "./renderer/electrobunNativeBlobStore";
import { createElectrobunNativeEngineClient } from "./renderer/electrobunNativeEngineClient";
import { createElectrobunNativeKeystore } from "./renderer/electrobunNativeKeystore";
import { createElectrobunNativeSQLiteRuntime } from "./renderer/electrobunNativeSqliteRuntime";
import { createElectrobunNativeBridgeClient } from "./renderer/nativeBridgeClient";

const hasNativeLibrary = isNativeLibraryAvailable();
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

function createMinimalFakeIndexedDb(): {
  readonly indexedDB: IDBFactory;
  readonly recordCount: () => number;
} {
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
  const indexedDB = {
    open(_name: string) {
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
    recordCount: () =>
      [...stores.values()].reduce((sum, map) => sum + map.size, 0),
  };
}

describe.if(hasNativeLibrary)("Electrobun native bridge end-to-end", () => {
  let rootDir = "";
  let engineManager: NativeEngineManager;
  let sqliteManager: NativeSqliteManager;
  let blobManager: NativeBlobManager;
  let keystoreManager: NativeKeystoreManager;
  let handler: (req: Request) => Promise<Response | null>;
  let bridgeClient: ReturnType<typeof createElectrobunNativeBridgeClient>;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "tearleads-electrobun-e2e-"));
    const token = createNativeBridgeToken();
    const keychainMap = new Map<string, string>();
    const memoryKeychain: NativeKeychainBackend = {
      delete: (service, account) =>
        keychainMap.delete(`${service}\0${account}`),
      get: (service, account) =>
        keychainMap.get(`${service}\0${account}`) ?? null,
      set: (service, account, secret) => {
        keychainMap.set(`${service}\0${account}`, secret);
      },
    };
    blobManager = new NativeBlobManager(join(rootDir, "native-blobs"));
    keystoreManager = new NativeKeystoreManager({
      keychain: memoryKeychain,
      service: "com.tearleads.app.e2e.local-keyring",
      stateFilePath: join(rootDir, ELECTROBUN_KEYSTORE_STATE_FILE),
    });
    engineManager = new NativeEngineManager({
      engineDir: join(rootDir, "native-engine"),
    });
    sqliteManager = new NativeSqliteManager({
      onWipeBlobs: async () => {
        await blobManager.wipeAll();
        await keystoreManager.wipeAll();
      },
      sqliteDir: join(rootDir, "native-sqlite"),
    });
    handler = createNativeBridgeHandler({
      authPolicy: {
        allowedHost: "127.0.0.1:3002",
        allowedOrigin: "http://127.0.0.1:3002",
        token,
      },
      blobManager,
      engineManager,
      keystoreManager,
      sqliteManager,
    });

    bridgeClient = createElectrobunNativeBridgeClient(
      token,
      async (path, init) => {
        const headers = new Headers(init?.headers);
        headers.set("host", "127.0.0.1:3002");
        headers.set("origin", "http://127.0.0.1:3002");
        const response = await handler(
          new Request(`http://127.0.0.1:3002${path}`, {
            ...init,
            headers,
          }),
        );
        if (!response) {
          throw new Error(`Unhandled native bridge path: ${path}`);
        }
        return response;
      },
    );
  });

  afterEach(async () => {
    engineManager.closeAll();
    sqliteManager.closeAll();
    await blobManager.closeAll();
    await rm(rootDir, { force: true, recursive: true });
  });

  test("drives native SQLite runtime, encrypted disk blobs, and device-reset wipe end-to-end", async () => {
    const runtime = createElectrobunNativeSQLiteRuntime(bridgeClient);
    const dbKey = randomBytes(32).toString("base64");

    expect(await runtime.client.ping()).toEqual({ message: "pong", ok: true });
    await runtime.client.init({
      cipher: "chacha20",
      dbName: "desktop-user",
      key: dbKey,
      persistence: "opfs-sahpool",
    });
    await runtime.client.exec({
      sql: "CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT)",
    });
    await runtime.client.exec({
      bind: ["n1", "stored in native SQLite3MultipleCiphers"],
      sql: "INSERT INTO notes (id, body) VALUES (?, ?)",
    });

    // Identity switch renewal creates a distinct client + id without workers.
    const previousId = runtime.id;
    runtime.renewClient?.();
    expect(runtime.id).not.toBe(previousId);

    await runtime.client.init({
      cipher: "chacha20",
      dbName: "desktop-user",
      key: dbKey,
      persistence: "opfs-sahpool",
    });
    const rows = await runtime.client.exec({
      rowMode: "object",
      sql: "SELECT id, body FROM notes",
    });
    expect(rows.rows).toEqual([
      { body: "stored in native SQLite3MultipleCiphers", id: "n1" },
    ]);

    // Encrypted disk blobs via createLazyEncryptedBlobStore + native backing store.
    const blobKey = crypto.getRandomValues(new Uint8Array(32));
    const encryptedStore = createLazyEncryptedBlobStore(
      "desktop-identity",
      async () => blobKey,
      (namespace) => createElectrobunNativeBlobStore(bridgeClient, namespace),
    );
    await encryptedStore.writeBytes(
      "doc/slot-1",
      ENCODER.encode("top-secret desktop attachment"),
    );

    // Verify ciphertext only on disk.
    const nsDirs = await readdir(join(rootDir, "native-blobs"));
    const blobFiles = await readdir(
      join(rootDir, "native-blobs", nsDirs[0] ?? ""),
    );
    const onDisk = await readFile(
      join(rootDir, "native-blobs", nsDirs[0] ?? "", blobFiles[0] ?? ""),
    );
    expect(DECODER.decode(onDisk)).not.toContain(
      "top-secret desktop attachment",
    );
    expect(await encryptedStore.readBytes("doc/slot-1")).toEqual(
      ENCODER.encode("top-secret desktop attachment"),
    );

    // Streaming write (> 4 MiB) + chunked read roundtrip.
    const largeBytes = new Uint8Array(4 * 1024 * 1024 + 512);
    for (let i = 0; i < largeBytes.byteLength; i += 1) {
      largeBytes[i] = i % 251;
    }
    const rawStore = createElectrobunNativeBlobStore(bridgeClient, "stream-ns");
    await rawStore.writeByteSource("big-slot", {
      byteLength: largeBytes.byteLength,
      async read(offset, byteLength) {
        return largeBytes.slice(offset, offset + byteLength);
      },
    });
    const opened = await rawStore.openByteSource("big-slot");
    expect(opened?.byteLength).toBe(largeBytes.byteLength);
    expect(await opened?.read(4 * 1024 * 1024, 512)).toEqual(
      largeBytes.slice(4 * 1024 * 1024),
    );

    // Full storage wipe removes BOTH native SQLite and native blobs.
    await bridgeClient.wipeStorage();
    expect(existsSync(join(rootDir, "native-sqlite"))).toBe(false);
    expect(existsSync(join(rootDir, "native-blobs"))).toBe(false);
    runtime.destroy();
  });

  test("drives createElectrobunNativeEngineClient end-to-end with ViewModel slices and encrypted blobs", async () => {
    const dbKey = randomBytes(32).toString("base64");
    const client = await createElectrobunNativeEngineClient(bridgeClient, {
      dbName: "desktop-engine-e2e",
      key: dbKey,
      persistence: "opfs-sahpool",
      runtimePeerSeed: "desktop-e2e-peer",
      scopeKey: "desktop-scope",
    });
    try {
      await client.dispatch({ method: "migrateSchema" });
      await client.dispatch({
        method: "upsertContainer",
        params: {
          displayName: "Electrobun Folder",
          id: "c-eb",
          organizationId: "org-eb",
        },
      });
      await client.dispatch({
        method: "saveDocument",
        params: {
          containerId: "c-eb",
          documentKind: "note",
          localId: "doc-eb-1",
          text: "# Desktop Native Engine\nWorks over loopback RPC",
        },
      });
      const snapshot = await client.refreshSlice("explorer", {
        containerId: "c-eb",
      });
      expect(snapshot.state.containers.some((c) => c.id === "c-eb")).toBe(true);
      expect(snapshot.state.documents[0]?.localId).toBe("doc-eb-1");

      const blobPayload = ENCODER.encode("electrobun-native-engine-blob");
      await client.dispatch({
        bytes: blobPayload,
        method: "writeBlob",
        storageKey: "eb/slot-1",
      });
      const readRes = await client.dispatch({
        method: "readBlob",
        storageKey: "eb/slot-1",
      });
      expect(readRes).toEqual({ bytes: blobPayload, kind: "blobRead" });
    } finally {
      await client.close();
    }

    await bridgeClient.wipeStorage();
    expect(existsSync(join(rootDir, "native-engine"))).toBe(false);
  });

  test("wraps and unwraps LocalKeyring sessions through native Rust AES-256-GCM", async () => {
    const manifestStore = createMemoryLocalKeyringManifestStore();
    const scope = { namespace: "tearleads.blob-store" };
    const keyring = createLocalKeyring({
      keystore: createElectrobunNativeKeystore(bridgeClient),
      manifestStore,
    });
    const session = await keyring.getOrCreateSession(scope);
    const reopened = await createLocalKeyring({
      keystore: createElectrobunNativeKeystore(bridgeClient),
      manifestStore,
    }).loadSession(scope);
    expect(reopened?.sqliteKey).toBe(session.sqliteKey);
    expect(reopened?.blobStoreKey).toEqual(session.blobStoreKey);
    session.dispose();
    reopened?.dispose();
  });

  test("migrates a pre-existing raw-bytes WebView manifest onto OS keychain and deletes the legacy IndexedDB key", async () => {
    const legacyDb = createMinimalFakeIndexedDb();
    const manifestStore = createMemoryLocalKeyringManifestStore();
    const scope = { namespace: "tearleads.desktop-upgrade" };

    // Pre-upgrade desktop install persisted raw-bytes in IndexedDB.
    const legacyKeyring = createWebViewLocalKeyring({
      indexedDB: legacyDb.indexedDB,
      manifestStore,
    });
    const before = await legacyKeyring.getOrCreateSession(scope);
    expect(before.manifest.rootKeyEnvelope.provider).toBe("browser-indexeddb");
    expect(legacyDb.recordCount()).toBe(1);
    legacyKeyring.close?.();

    // Post-upgrade Electrobun unwraps the legacy manifest, re-wraps onto OS
    // keychain via the native bridge, and removes the old raw-bytes key.
    const upgraded = createLocalKeyring({
      keystore: createElectrobunNativeKeystore(bridgeClient, {
        legacyIndexedDB: legacyDb.indexedDB,
      }),
      manifestStore,
    });
    const migrated = await upgraded.loadSession(scope);
    expect(migrated?.sqliteKey).toBe(before.sqliteKey);
    expect(migrated?.blobStoreKey).toEqual(before.blobStoreKey);
    expect(migrated?.manifest.rootKeyEnvelope.provider).toBe(
      "electrobun-os-keychain",
    );
    expect(legacyDb.recordCount()).toBe(0);
    before.dispose();
    migrated?.dispose();
    upgraded.close?.();
  });

  test("rejects unauthenticated requests at the bridge handler", async () => {
    for (const path of [
      ELECTROBUN_NATIVE_SQLITE_PATH,
      ELECTROBUN_NATIVE_ENGINE_PATH,
      ELECTROBUN_NATIVE_KEYSTORE_ENSURE_PATH,
    ]) {
      const response = await handler(
        new Request(`http://127.0.0.1:3002${path}`, {
          body: JSON.stringify({ connectionId: "evil", method: "ping" }),
          headers: {
            host: "127.0.0.1:3002",
            origin: "http://127.0.0.1:3002",
          },
          method: "POST",
        }),
      );
      expect(response?.status).toBe(403);
    }
  });
});
