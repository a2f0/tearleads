import { describe, expect, test } from "bun:test";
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
});
