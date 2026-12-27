import { expect, test } from "bun:test";
import {
  resolveCapacitorNativeEngineCapabilities,
  type TearleadsEnginePlugin,
} from "./tearleadsEnginePlugin";

function createFakeEnginePlugin(): TearleadsEnginePlugin {
  return {
    async addListener() {
      return { remove: async () => undefined };
    },
    async engineRpc({ method }) {
      return {
        responseJson:
          method === "ping"
            ? JSON.stringify({ message: "pong", ok: true })
            : JSON.stringify({ ok: true }),
      };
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
}

test("resolveCapacitorNativeEngineCapabilities validates capability flags", async () => {
  const plugin = createFakeEnginePlugin();
  expect(await resolveCapacitorNativeEngineCapabilities(plugin)).toEqual({
    hasNativeData: false,
    nativeEngine: true,
    nativeKeystore: true,
  });

  const malformedPlugin: TearleadsEnginePlugin = {
    ...plugin,
    getCapabilities: async () =>
      JSON.parse('{"hasNativeData":false,"nativeEngine":"yes"}'),
  };
  await expect(
    resolveCapacitorNativeEngineCapabilities(malformedPlugin),
  ).rejects.toThrow("malformed flags");
});
