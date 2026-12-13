import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PERSISTENT_STORAGE_POLICY } from "@tearleads/client-sdk/sqlite";
import { createCapacitorSQLiteRuntime } from "../database/capacitorSQLiteRuntime";
import { resolveCapacitorStorageHostOptions } from "./capacitorStorageHostOptions";
import type { TearleadsEnginePlugin } from "./tearleadsEnginePlugin";

function createStubPlugin(): {
  readonly plugin: TearleadsEnginePlugin;
  readonly sqliteMethods: string[];
} {
  const sqliteMethods: string[] = [];
  const plugin: TearleadsEnginePlugin = {
    async blobDelete() {},
    async blobRead() {
      return { exists: false, totalByteLength: 0 };
    },
    async blobStat() {
      return { byteLength: 0, exists: false };
    },
    async blobWrite() {},
    async blobWriteAbort() {},
    async blobWriteBegin() {
      return { uploadId: "u1" };
    },
    async blobWriteChunk() {},
    async blobWriteCommit() {},
    async engineRpc() {
      return { responseJson: JSON.stringify({ ok: true }) };
    },
    async getCapabilities() {
      return {
        hasNativeData: false,
        nativeBlobs: true,
        nativeEngine: true,
        nativeKeystore: true,
        nativeSqlite: true,
      };
    },
    async keystoreDelete() {},
    async keystoreEnsure({ scopeHash }) {
      return {
        keyId: `ios-keychain:v1:${scopeHash}`,
        provider: "ios-keychain",
      };
    },
    async keystoreUnwrap() {
      return { plaintextBase64: "" };
    },
    async keystoreWrap({ keyId }) {
      return {
        algorithm: "aes-256-gcm",
        ciphertextBase64: "",
        ivBase64: "",
        keyId,
        provider: "ios-keychain",
      };
    },
    async sqliteRpc({ method }) {
      sqliteMethods.push(method);
      return {
        responseJson:
          method === "ping"
            ? JSON.stringify({ message: "pong", ok: true })
            : JSON.stringify({ ok: true }),
      };
    },
    async storageWipe() {},
  };
  return { plugin, sqliteMethods };
}

describe("resolveCapacitorStorageHostOptions", () => {
  test("disables reuseDatabaseWorker and OPFS pagehide release for native iOS/Android installs", async () => {
    const { plugin, sqliteMethods } = createStubPlugin();
    const options = resolveCapacitorStorageHostOptions({
      isNativePlatform: true,
      platform: "ios",
      plugin,
      useNativeEngine: true,
      useNativeKeystore: true,
      useNativeStorage: true,
    });

    expect(options.reuseDatabaseWorker).toBe(false);
    expect(options.releaseDatabaseOnPageHide).toBe(false);
    expect(options.storagePersistence).toBe(PERSISTENT_STORAGE_POLICY);
    expect(options.createBackingBlobStore).toBeDefined();
    expect(options.createEngineClient).toBeDefined();
    expect(options.createWrappingKeyKeystore?.().provider).toBe("ios-keychain");
    expect(options.localKeyringKeyMaterialStorage).toBeUndefined();
    expect(options.createSQLiteRuntime).not.toBe(createCapacitorSQLiteRuntime);

    const runtime = options.createSQLiteRuntime?.();
    expect(await runtime?.client.ping()).toEqual({ message: "pong", ok: true });
    expect(sqliteMethods).toEqual(["ping"]);
    runtime?.destroy();
  });

  test("keeps reuseDatabaseWorker and OPFS pagehide release active for legacy webview-pinned mobile installs", () => {
    const { plugin } = createStubPlugin();
    const options = resolveCapacitorStorageHostOptions({
      isNativePlatform: true,
      platform: "android",
      plugin,
      useNativeEngine: false,
      useNativeKeystore: false,
      useNativeStorage: false,
    });

    expect(options.reuseDatabaseWorker).toBe(true);
    expect(options.releaseDatabaseOnPageHide).toBe(true);
    expect(options.storagePersistence).toBe(PERSISTENT_STORAGE_POLICY);
    expect(options.createBackingBlobStore).toBeUndefined();
    expect(options.createEngineClient).toBeFunction();
    expect(options.deleteEngineDatabase).toBeFunction();
    expect(options.createSQLiteRuntime).toBe(createCapacitorSQLiteRuntime);
    expect(options.createWrappingKeyKeystore).toBeUndefined();
    expect(options.localKeyringKeyMaterialStorage).toBe("raw-bytes");
  });

  test("keeps reuseDatabaseWorker active and uses standard CryptoKey IndexedDB in the browser dev shell", () => {
    const { plugin } = createStubPlugin();
    const options = resolveCapacitorStorageHostOptions({
      isNativePlatform: false,
      platform: "web",
      plugin,
      useNativeEngine: false,
      useNativeKeystore: false,
      useNativeStorage: false,
    });

    expect(options.reuseDatabaseWorker).toBe(true);
    expect(options.releaseDatabaseOnPageHide).toBe(true);
    expect(options.createBackingBlobStore).toBeUndefined();
    expect(options.createEngineClient).toBeFunction();
    expect(options.deleteEngineDatabase).toBeFunction();
    expect(options.createSQLiteRuntime).toBe(createCapacitorSQLiteRuntime);
    expect(options.createWrappingKeyKeystore).toBeUndefined();
    expect(options.localKeyringKeyMaterialStorage).toBeUndefined();
  });

  test("ships /engine-worker.js and tearleads_engine_wasm.wasm via buildWorker and exercises WebView fallback open and unopened delete", async () => {
    const buildWorkerSource = readFileSync(
      fileURLToPath(new URL("../../scripts/buildWorker.ts", import.meta.url)),
      "utf8",
    );
    expect(buildWorkerSource).toContain('"engine-worker.js"');
    expect(buildWorkerSource).toContain('"tearleads_engine_wasm.wasm"');
    expect(
      existsSync(
        fileURLToPath(
          import.meta.resolve("@tearleads/client-sdk/sqlite/engine-worker.js"),
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(
        fileURLToPath(
          import.meta.resolve(
            "@tearleads/client-sdk/sqlite/tearleads_engine_wasm.wasm",
          ),
        ),
      ),
    ).toBe(true);

    const spawnedUrls: Array<string | URL> = [];
    const seenMethods: string[] = [];
    class StubCapacitorWorker {
      private readonly listeners = new Set<(event: MessageEvent) => void>();
      constructor(url: string | URL) {
        spawnedUrls.push(url);
      }
      addEventListener(type: string, fn: (event: MessageEvent) => void) {
        if (type === "message") this.listeners.add(fn);
      }
      removeEventListener(type: string, fn: (event: MessageEvent) => void) {
        if (type === "message") this.listeners.delete(fn);
      }
      postMessage(raw: unknown) {
        const id = Reflect.get(raw as object, "id");
        const method = String(Reflect.get(raw as object, "method"));
        seenMethods.push(method);
        const payload =
          method === "open"
            ? { kind: "opened" }
            : method === "delete"
              ? { kind: "deleted" }
              : { kind: "closed" };
        queueMicrotask(() => {
          for (const fn of this.listeners) {
            fn(
              new MessageEvent("message", { data: { id, ok: true, payload } }),
            );
          }
        });
      }
      terminate() {}
    }
    class StubChannel {
      addEventListener() {}
      removeEventListener() {}
      postMessage() {}
      close() {}
    }

    const saved = new Map<PropertyKey, PropertyDescriptor | undefined>();
    const replacements: ReadonlyArray<readonly [PropertyKey, unknown]> = [
      ["BroadcastChannel", StubChannel],
      [
        "navigator",
        {
          locks: {
            request: (
              name: string,
              a: unknown,
              b?: (lock: unknown) => Promise<void>,
            ) => (typeof a === "function" ? a : b)?.({ name }),
          },
        },
      ],
      ["Worker", StubCapacitorWorker],
    ];
    for (const [key, value] of replacements) {
      saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, {
        configurable: true,
        value,
        writable: true,
      });
    }
    try {
      const { plugin } = createStubPlugin();
      const options = resolveCapacitorStorageHostOptions({
        isNativePlatform: false,
        platform: "web",
        plugin,
        useNativeEngine: false,
        useNativeKeystore: false,
        useNativeStorage: false,
      });
      const client = await options.createEngineClient?.({
        dbName: "/app-identity-cap-web.db",
        key: "k-web",
        persistence: "memory",
        scopeKey: "cap-web",
      });
      expect(client).toBeDefined();
      await client?.deleteDatabase?.();
      await options.deleteEngineDatabase?.({
        dbName: "/app-identity-cap-other.db",
        persistence: "opfs-sahpool",
        scopeKey: "cap-other",
      });
    } finally {
      for (const [key, desc] of saved) {
        if (desc) {
          Object.defineProperty(globalThis, key, desc);
        } else {
          Reflect.deleteProperty(globalThis, key);
        }
      }
    }

    expect(spawnedUrls).toEqual(["/engine-worker.js", "/engine-worker.js"]);
    expect(seenMethods).toEqual(["open", "delete", "close", "delete"]);
  });
});
