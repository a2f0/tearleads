import {
  createNativeBridgeLocalKeyringManifestStore,
  type LocalKeyringManifestStore,
} from "@tearleads/client-sdk";
import { ELECTROBUN_NATIVE_MANIFEST_PATHS } from "../nativeBridgeProtocol";
import type { ElectrobunNativeBridgeClient } from "./nativeBridgeClient";

export interface ElectrobunNativeManifestStoreOptions {
  /**
   * Optional override for lazy legacy WebView manifest migration (used in
   * tests). When omitted, lazily opens the browser IndexedDB / localStorage
   * manifest store only when needed.
   */
  readonly createLegacyManifestStore?:
    | (() => LocalKeyringManifestStore)
    | undefined;
  /**
   * Maximum milliseconds best-effort legacy WebView cleanup waits before
   * continuing (default 1500ms).
   */
  readonly legacyCleanupTimeoutMs?: number | undefined;
}

/**
 * Electrobun {@link LocalKeyringManifestStore} persisted in native desktop
 * app-data storage (`Utils.paths.userData/native-keyring/`) via the Bun
 * main-process loopback bridge.
 *
 * Pre-existing WebView IndexedDB / localStorage manifests are migrated lazily
 * on first read or creation via atomic `create-if-absent` and cleaned up from
 * the legacy store so WebView origin eviction can no longer lose local keyring
 * manifests.
 */
export function createElectrobunNativeLocalKeyringManifestStore(
  bridge: ElectrobunNativeBridgeClient,
  options?: ElectrobunNativeManifestStoreOptions,
): LocalKeyringManifestStore {
  return createNativeBridgeLocalKeyringManifestStore({
    ...options,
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
