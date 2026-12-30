import { describe, expect, test } from "bun:test";
import { PERSISTENT_STORAGE_POLICY } from "@tearleads/client-sdk/sqlite";
import { createTelemetryConsent } from "app/host/telemetryConsent";
import { createElectrobunHostConfig } from "./electrobunHostConfig";
import type { ElectrobunNativeBridgeClient } from "./nativeBridgeClient";

function createStubBridgeClient(): {
  readonly bridge: ElectrobunNativeBridgeClient;
  readonly postedPaths: string[];
  readonly wiped: () => number;
} {
  const postedPaths: string[] = [];
  let wipeCount = 0;
  const bridge: ElectrobunNativeBridgeClient = {
    async postBinary(path) {
      postedPaths.push(path);
      return new Uint8Array();
    },
    async postEmpty(path) {
      postedPaths.push(path);
    },
    async postJson(path, payload) {
      postedPaths.push(path);
      if (path === "/__electrobun/native/engine/events") {
        return { closed: true, epoch: 1, events: [] };
      }
      const method =
        typeof payload === "object" && payload !== null
          ? Reflect.get(payload, "method")
          : null;
      if (method === "enableNativeSync") {
        return { epoch: 1, ok: true };
      }
      return { ok: true };
    },
    async postJsonNoContent(path) {
      postedPaths.push(path);
    },
    async wipeStorage() {
      wipeCount += 1;
    },
  };
  return { bridge, postedPaths, wiped: () => wipeCount };
}

describe("createElectrobunHostConfig", () => {
  test("wires native storage/engine adapters and retires reuseDatabaseWorker and OPFS pagehide workarounds", async () => {
    const { bridge, postedPaths, wiped } = createStubBridgeClient();
    const config = createElectrobunHostConfig({
      apiBaseUrl: "https://api.tearleads.com",
      appVersion: "1.2.3",
      diagnostics: undefined,
      gitSha: "abc1234",
      nativeBridgeClient: bridge,
      packageVersionsJson: undefined,
      telemetryConsent: createTelemetryConsent(),
      useNativeKeystore: true,
      wsUrl: "wss://api.tearleads.com/events",
    });

    expect(config.releaseDatabaseOnPageHide).toBe(false);
    expect(config.showTestSystemWarning).toBe(false);
    expect(config.storagePersistence).toBe(PERSISTENT_STORAGE_POLICY);
    expect(config.createEngineClient).toBeDefined();
    expect(config.deleteEngineDatabase).toBeDefined();
    expect(config.engineIdentityKeys).toBeDefined();
    expect(config.localKeyringKeyMaterialStorage).toBeUndefined();
    expect(config.createLocalKeyringManifestStore).toBeFunction();
    expect(config.createWrappingKeyKeystore?.().provider).toBe(
      "electrobun-os-keychain",
    );
    expect(config.createFileSaver?.().saveFileStream).toBeFunction();

    await config.clearNativeCache?.();
    expect(wiped()).toBe(1);

    const client = await config.createEngineClient?.({
      dbName: "desktop-test",
      key: "",
      persistence: "memory",
      scopeKey: "desktop-scope",
    });
    expect(client).toBeDefined();
    expect(postedPaths).toContain("/__electrobun/native/engine");
    await client?.close();
  });

  test("selects headless CryptoKey keystore when OS keychain is unavailable without falling back to raw-bytes", () => {
    const { bridge } = createStubBridgeClient();
    const originalIndexedDB = globalThis.indexedDB;
    const hadIndexedDB = "indexedDB" in globalThis;
    Reflect.set(globalThis, "indexedDB", {} as IDBFactory);
    try {
      const config = createElectrobunHostConfig({
        apiBaseUrl: "http://localhost:3001",
        appVersion: undefined,
        diagnostics: undefined,
        gitSha: undefined,
        nativeBridgeClient: bridge,
        packageVersionsJson: undefined,
        showTestSystemWarning: true,
        telemetryConsent: createTelemetryConsent(),
        useNativeKeystore: false,
        wsUrl: "ws://localhost:3001/events",
      });

      expect(config.releaseDatabaseOnPageHide).toBe(false);
      expect(config.showTestSystemWarning).toBe(true);
      expect(config.localKeyringKeyMaterialStorage).toBeUndefined();
      expect(config.createLocalKeyringManifestStore).toBeUndefined();
      expect(config.createWrappingKeyKeystore?.().provider).toBe(
        "electrobun-indexeddb-cryptokey",
      );
    } finally {
      if (hadIndexedDB) {
        Reflect.set(globalThis, "indexedDB", originalIndexedDB);
      } else {
        Reflect.deleteProperty(globalThis, "indexedDB");
      }
    }
  });

  test("forwards transparencyTrustManifestJson onto AppHostConfig and native engine client", async () => {
    const manifest = '{"version":1,"tier":"staging"}';
    const { bridge } = createStubBridgeClient();
    const config = createElectrobunHostConfig({
      apiBaseUrl: "https://api-staging.tearleads.com",
      appVersion: undefined,
      diagnostics: undefined,
      gitSha: undefined,
      nativeBridgeClient: bridge,
      packageVersionsJson: undefined,
      telemetryConsent: createTelemetryConsent(),
      transparencyTrustManifestJson: manifest,
      useNativeKeystore: true,
      wsUrl: "wss://api-staging.tearleads.com/events",
    });
    expect(config.transparencyTrustManifestJson).toBe(manifest);
    const client = await config.createEngineClient?.({
      dbName: "desktop-vault",
      key: "",
      persistence: "memory",
      scopeKey: "desktop-scope",
    });
    expect(client).toBeDefined();
    await expect(
      client?.dispatch({
        config: {
          apiOrigin: "https://api-staging.tearleads.com",
          deviceId: "dev-1",
          transparencyTrustManifestJson: '{"version":1,"tier":"production"}',
          userId: "user-1",
        },
        method: "syncStart",
      }),
    ).rejects.toThrow(/cannot override host-pinned trust manifest/);
    await client?.close();
  });
});
