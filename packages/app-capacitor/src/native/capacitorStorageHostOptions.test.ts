import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PERSISTENT_STORAGE_POLICY } from "@tearleads/client-sdk/sqlite";
import { CAPACITOR_WORKER_ASSETS } from "../../scripts/buildWorker";
import { resolveCapacitorStorageHostOptions } from "./capacitorStorageHostOptions";
import type { TearleadsEnginePlugin } from "./tearleadsEnginePlugin";

function createStubPlugin(): {
  readonly engineMethods: string[];
  readonly plugin: TearleadsEnginePlugin;
} {
  const engineMethods: string[] = [];
  const plugin: TearleadsEnginePlugin = {
    async addListener() {
      return { remove: async () => undefined };
    },
    async engineRpc({ method }) {
      engineMethods.push(method);
      return { responseJson: JSON.stringify({ ok: true }) };
    },
    async getCapabilities() {
      return {
        hasNativeData: false,
        nativeEngine: true,
        nativeKeystore: true,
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
    async manifestCreateIfAbsent({ manifestJson }) {
      return { created: true, manifestJson };
    },
    async manifestDelete() {},
    async manifestLoad() {
      return { manifestJson: null };
    },
    async manifestSave() {},
    async storageWipe() {},
  };
  return { engineMethods, plugin };
}

describe("resolveCapacitorStorageHostOptions", () => {
  test("wires native Rust engine and OS keystore with OPFS pagehide release disabled on native iOS/Android", async () => {
    const { engineMethods, plugin } = createStubPlugin();
    const options = resolveCapacitorStorageHostOptions({
      isNativePlatform: true,
      platform: "ios",
      plugin,
      useNativeEngine: true,
      useNativeKeystore: true,
    });

    expect(options.releaseDatabaseOnPageHide).toBe(false);
    expect(options.storagePersistence).toBe(PERSISTENT_STORAGE_POLICY);
    expect(options.createEngineClient).toBeDefined();
    expect(options.deleteEngineDatabase).toBeDefined();
    expect(options.engineIdentityKeys).toBeDefined();
    expect(options.createLocalKeyringManifestStore).toBeFunction();
    expect(options.createWrappingKeyKeystore?.().provider).toBe("ios-keychain");

    const client = await options.createEngineClient?.({
      dbName: "mobile-vault",
      key: "",
      persistence: "memory",
      scopeKey: "mobile-scope",
    });
    expect(client).toBeDefined();
    await client?.close();
    expect(engineMethods).toEqual(["open", "enableNativeSync", "close"]);
  });

  test("uses browser /engine-worker.js and standard CryptoKey IndexedDB in the browser dev shell", () => {
    const { plugin } = createStubPlugin();
    const options = resolveCapacitorStorageHostOptions({
      isNativePlatform: false,
      platform: "web",
      plugin,
      useNativeEngine: false,
      useNativeKeystore: false,
    });

    expect(options.releaseDatabaseOnPageHide).toBe(true);
    expect(options.createEngineClient).toBeFunction();
    expect(options.deleteEngineDatabase).toBeFunction();
    expect(options.engineIdentityKeys).toBeDefined();
    expect(options.createLocalKeyringManifestStore).toBeUndefined();
    expect(options.createWrappingKeyKeystore).toBeUndefined();
  });

  test("retires worker.js while shipping /engine-worker.js for the browser dev shell", async () => {
    expect(CAPACITOR_WORKER_ASSETS).not.toContain("worker.js");
    expect(CAPACITOR_WORKER_ASSETS).toContain("engine-worker.js");
    expect(CAPACITOR_WORKER_ASSETS).toContain("tearleads_engine_wasm.wasm");
    for (const asset of CAPACITOR_WORKER_ASSETS) {
      expect(
        existsSync(
          fileURLToPath(
            import.meta.resolve(`@tearleads/client-sdk/sqlite/${asset}`),
          ),
        ),
      ).toBe(true);
    }

    const spawnedUrls: Array<string | URL> = [];
    const seenMethods: string[] = [];
    class StubCapacitorWorker {
      private readonly listeners = new Set<(event: MessageEvent) => void>();
      constructor(url: string | URL) {
        spawnedUrls.push(url);
        // A worker reports by itself once its script runs.
        queueMicrotask(() => this.emit({ event: "workerStarted" }));
      }
      private emit(data: unknown) {
        for (const fn of this.listeners) {
          fn(new MessageEvent("message", { data }));
        }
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
        queueMicrotask(() => this.emit({ id, ok: true, payload }));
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

  test("pins host transparencyTrustManifestJson on Capacitor native clients and fails closed on override or blank", async () => {
    const { plugin } = createStubPlugin();
    const blankOptions = resolveCapacitorStorageHostOptions({
      isNativePlatform: true,
      platform: "android",
      plugin,
      transparencyTrustManifestJson: "  ",
      useNativeEngine: true,
      useNativeKeystore: true,
    });
    await expect(
      blankOptions.createEngineClient?.({
        dbName: "blank-vault",
        key: "",
        persistence: "memory",
        scopeKey: "blank-scope",
      }),
    ).rejects.toThrow(/non-empty JSON string/);

    const pinned = resolveCapacitorStorageHostOptions({
      isNativePlatform: true,
      platform: "ios",
      plugin,
      transparencyTrustManifestJson: '{"version":1,"tier":"staging"}',
      useNativeEngine: true,
      useNativeKeystore: true,
    });
    const client = await pinned.createEngineClient?.({
      dbName: "pinned-vault",
      key: "",
      persistence: "memory",
      scopeKey: "pinned-scope",
    });
    const overrideErr = client?.dispatch({
      config: {
        apiOrigin: "https://api-staging.tearleads.com",
        deviceId: "dev-ios-1",
        transparencyTrustManifestJson: '{"version":1,"tier":"local"}',
        userId: "user-1",
      },
      method: "syncStart",
    });
    await expect(overrideErr).rejects.toThrow(
      /cannot override host-pinned trust manifest/,
    );
    await client?.close();
  });
});
