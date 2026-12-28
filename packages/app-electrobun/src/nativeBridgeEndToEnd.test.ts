import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLocalKeyring,
  createMemoryLocalKeyringManifestStore,
  createWebViewLocalKeyring,
} from "@tearleads/client-sdk";
import {
  isNativeLibraryAvailable,
  type NativeKeychainBackend,
} from "@tearleads/core/native";
import { createTestLoopbackBridgeClient } from "./nativeBridge.testUtils";
import { createNativeBridgeToken } from "./nativeBridgeAuth";
import { createNativeBridgeHandler } from "./nativeBridgeHandler";
import {
  ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH,
  ELECTROBUN_NATIVE_ENGINE_PATH,
  ELECTROBUN_NATIVE_ENGINE_PROTO_PATH,
  ELECTROBUN_NATIVE_KEYSTORE_ENSURE_PATH,
  ELECTROBUN_NATIVE_MANIFEST_PATHS,
} from "./nativeBridgeProtocol";
import { NativeEngineManager } from "./nativeEngineManager";
import {
  ELECTROBUN_KEYSTORE_STATE_FILE,
  NativeKeystoreManager,
} from "./nativeKeystoreManager";
import {
  ELECTROBUN_MANIFEST_DIR_NAME,
  NativeManifestManager,
} from "./nativeManifestManager";
import {
  createElectrobunNativeEngineClient,
  createElectrobunNativeEngineIdentityKeys,
} from "./renderer/electrobunNativeEngineClient";
import { createElectrobunNativeKeystore } from "./renderer/electrobunNativeKeystore";
import { createElectrobunNativeLocalKeyringManifestStore } from "./renderer/electrobunNativeManifestStore";
import type { ElectrobunNativeBridgeClient } from "./renderer/nativeBridgeClient";

const hasNativeLibrary = isNativeLibraryAvailable();
const ENCODER = new TextEncoder();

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
  let keystoreManager: NativeKeystoreManager;
  let manifestManager: NativeManifestManager;
  let handler: (req: Request) => Promise<Response | null>;
  let bridgeClient: ElectrobunNativeBridgeClient;
  let seenPaths: string[] = [];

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
    keystoreManager = new NativeKeystoreManager({
      keychain: memoryKeychain,
      service: "com.tearleads.app.e2e.local-keyring",
      stateFilePath: join(rootDir, ELECTROBUN_KEYSTORE_STATE_FILE),
    });
    manifestManager = new NativeManifestManager({
      manifestDir: join(rootDir, ELECTROBUN_MANIFEST_DIR_NAME),
    });
    engineManager = new NativeEngineManager({
      engineDir: join(rootDir, "native-engine"),
      onWipeSiblingStorage: async () => {
        await manifestManager.wipeAll();
        await keystoreManager.wipeAll();
      },
    });
    handler = createNativeBridgeHandler({
      authPolicy: {
        allowedHost: "127.0.0.1:3002",
        allowedOrigin: "http://127.0.0.1:3002",
        token,
      },
      engineManager,
      keystoreManager,
      manifestManager,
    });

    seenPaths = [];
    bridgeClient = createTestLoopbackBridgeClient(token, handler, (path) => {
      seenPaths.push(path);
    });
  });

  afterEach(async () => {
    engineManager.closeAll();
    await rm(rootDir, { force: true, recursive: true });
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

      const exported = await client.dispatch({
        method: "exportBackup",
        options: { password: "electrobun-proto-backup-pass" },
      });
      expect(exported.kind).toBe("backupExported");
      if (exported.kind === "backupExported") {
        const inspected = await client.dispatch({
          archiveBytes: exported.result.bytes,
          method: "inspectBackup",
          password: "electrobun-proto-backup-pass",
        });
        expect(inspected.kind).toBe("backupInspected");
        if (inspected.kind === "backupInspected") {
          expect(inspected.result.encrypted).toBe(true);
          expect(inspected.result.rowCount).toBeGreaterThanOrEqual(2);
        }
      }
      // Migrated RPCs (migrateSchema, listSliceRevisions, writeBlob, readBlob,
      // exportBackup, inspectBackup) must route over the binary Protobuf path.
      expect(
        seenPaths.filter((p) => p === ELECTROBUN_NATIVE_ENGINE_PROTO_PATH)
          .length,
      ).toBeGreaterThanOrEqual(6);
    } finally {
      await client.close();
    }

    await bridgeClient.wipeStorage();
    expect(existsSync(join(rootDir, "native-engine"))).toBe(false);
  });

  test("creates and derives identities in an engine that leaves nothing behind", async () => {
    const keys = createElectrobunNativeEngineIdentityKeys(bridgeClient);
    const created = await keys.create();
    expect(created.seedPhrase.split(" ")).toHaveLength(24);
    expect(await keys.derive(created.seedPhrase)).toEqual(created);
    expect(await keys.derivePublic(created.seedPhrase)).toEqual({
      encapsulationPublicKey: created.encapsulationKeyPair.publicKey,
      signingFingerprint: created.signingFingerprint,
      signingPublicKey: created.signingKeyPair.signingPublicKey,
    });
    await expect(keys.derive("not a phrase")).rejects.toThrow("24 words");
    expect(existsSync(join(rootDir, "native-engine"))).toBe(false);
  });

  test("wraps and unwraps LocalKeyring sessions through native Rust AES-256-GCM and native app-data manifests", async () => {
    const legacyManifestStore = createMemoryLocalKeyringManifestStore();
    const manifestStore = createElectrobunNativeLocalKeyringManifestStore(
      bridgeClient,
      {
        createLegacyManifestStore: () => legacyManifestStore,
      },
    );
    const scope = { namespace: "tearleads.blob-store" };
    const keyring = createLocalKeyring({
      keystore: createElectrobunNativeKeystore(bridgeClient),
      manifestStore,
    });
    const session = await keyring.getOrCreateSession(scope);
    expect(existsSync(join(rootDir, ELECTROBUN_MANIFEST_DIR_NAME))).toBe(true);
    const reopenedStore = createElectrobunNativeLocalKeyringManifestStore(
      bridgeClient,
      {
        createLegacyManifestStore: () => legacyManifestStore,
      },
    );
    const reopened = await createLocalKeyring({
      keystore: createElectrobunNativeKeystore(bridgeClient),
      manifestStore: reopenedStore,
    }).loadSession(scope);
    expect(reopened?.sqliteKey).toBe(session.sqliteKey);
    expect(reopened?.blobStoreKey).toEqual(session.blobStoreKey);
    session.dispose();
    reopened?.dispose();
    manifestStore.close?.();
    reopenedStore.close?.();

    await bridgeClient.wipeStorage();
    expect(existsSync(join(rootDir, ELECTROBUN_MANIFEST_DIR_NAME))).toBe(false);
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

  test("drives Rust NativeSyncDriver end-to-end through Electrobun loopback events without JS syncNetwork", async () => {
    const authHeaders: string[] = [];
    const mockApi = Bun.serve({
      fetch: (req) => {
        if (new URL(req.url).pathname === "/auth/sessions") {
          authHeaders.push(req.headers.get("authorization") ?? "");
          return Response.json({ sessions: [] });
        }
        return new Response("Not found", { status: 404 });
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    const client = await createElectrobunNativeEngineClient(bridgeClient, {
      dbName: "desktop-native-sync-e2e",
      key: randomBytes(32).toString("base64"),
      persistence: "memory",
      runtimePeerSeed: "desktop-sync-peer",
      scopeKey: "desktop-sync-scope",
    });
    try {
      await client.dispatch({ method: "migrateSchema" });
      const metrics: string[] = [];
      let workflowResolved = false;
      const done = new Promise<void>((resolve) => {
        client.onHttpMetric?.((event) => {
          metrics.push(`${event.phase}:${event.method}`);
        });
        client.onSyncStatus((status) => {
          if (
            status.lastWorkflowResult?.kind === "remoteAuthWorkflow" &&
            status.lastWorkflowResult.ok
          ) {
            workflowResolved = true;
            resolve();
          }
        });
      });

      await client.dispatch({
        config: {
          apiOrigin: mockApi.url.origin,
          deviceId: "dev-eb-sync",
          userId: "user-eb-sync",
        },
        initialCrawl: false,
        method: "syncStart",
        session: {
          issuedAtMs: 1_775_044_800_000,
          token: "eb-native-token",
          userId: "user-eb-sync",
        },
      });
      await client.dispatch({
        input: { operation: "listSessions" },
        method: "remoteAuthWorkflow",
      });

      await Promise.race([
        done,
        Bun.sleep(5_000).then(() => {
          throw new Error(
            "Timed out waiting for NativeSyncDriver workflow result over Electrobun events bridge.",
          );
        }),
      ]);
      expect(workflowResolved).toBe(true);
      expect(authHeaders).toEqual(["Bearer eb-native-token"]);
      expect(metrics).toContain("start:GET");
      expect(metrics).toContain("finish:GET");
      expect(seenPaths).toContain(ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH);
    } finally {
      await client.close();
      await mockApi.stop(true);
    }
  });

  test("rejects unauthenticated requests at the bridge handler", async () => {
    for (const path of [
      ELECTROBUN_NATIVE_ENGINE_PATH,
      ELECTROBUN_NATIVE_ENGINE_PROTO_PATH,
      ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH,
      ELECTROBUN_NATIVE_KEYSTORE_ENSURE_PATH,
      ELECTROBUN_NATIVE_MANIFEST_PATHS.load,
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
