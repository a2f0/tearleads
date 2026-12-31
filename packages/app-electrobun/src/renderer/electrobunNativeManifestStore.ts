import {
  createNativeBridgeLocalKeyringManifestStore,
  type LocalKeyringManifestStore,
} from "@tearleads/client-sdk";
import { ELECTROBUN_NATIVE_MANIFEST_PATHS } from "../nativeBridgeProtocol";
import type { ElectrobunNativeBridgeClient } from "./nativeBridgeClient";

/**
 * Electrobun {@link LocalKeyringManifestStore} persisted in native desktop
 * app-data storage (`Utils.paths.userData/native-keyring/`) via the Bun
 * main-process loopback bridge.
 */
export function createElectrobunNativeLocalKeyringManifestStore(
  bridge: ElectrobunNativeBridgeClient,
): LocalKeyringManifestStore {
  return createNativeBridgeLocalKeyringManifestStore({
    storeLabel: "Electrobun",
    transport: {
      createIfAbsent: (input) =>
        bridge.postJson(ELECTROBUN_NATIVE_MANIFEST_PATHS.createIfAbsent, input),
      delete: (scopeHash) =>
        bridge.postJsonNoContent(ELECTROBUN_NATIVE_MANIFEST_PATHS.delete, {
          scopeHash,
        }),
      load: (scopeHash) =>
        bridge.postJson(ELECTROBUN_NATIVE_MANIFEST_PATHS.load, { scopeHash }),
      save: (input) =>
        bridge.postJsonNoContent(ELECTROBUN_NATIVE_MANIFEST_PATHS.save, input),
    },
  });
}
