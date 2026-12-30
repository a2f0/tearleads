import { PERSISTENT_STORAGE_POLICY } from "@tearleads/client-sdk/sqlite";
import type { AppHostConfigOptions } from "app/host/AppHostConfig";
import {
  createCapacitorNativeEngineClient,
  createCapacitorNativeEngineIdentityKeys,
  createCapacitorWebEngineClient,
  createCapacitorWebEngineIdentityKeys,
  deleteCapacitorNativeEngineDatabase,
  deleteCapacitorWebEngineDatabase,
} from "./capacitorNativeEngineClient";
import { resolveCapacitorKeyringHostOptions } from "./capacitorNativeKeystore";
import type { TearleadsEnginePlugin } from "./tearleadsEnginePlugin";

export interface CapacitorStorageHostOptionsInput {
  readonly isNativePlatform: boolean;
  readonly platform: string;
  readonly plugin: TearleadsEnginePlugin;
  readonly transparencyTrustManifestJson?: string | undefined;
  readonly useNativeEngine: boolean;
  readonly useNativeKeystore: boolean;
}

/**
 * Resolves the engine, keystore, and storage lifecycle options for Capacitor
 * boot:
 * - Native iOS / Android (`useNativeEngine: true`): runs in-process on
 *   `libtearleads_native` via `TearleadsEngine.engineRpc` + iOS Keychain /
 *   Android Keystore with `releaseDatabaseOnPageHide: false`.
 * - Browser dev shell (`!isNativePlatform`): runs `/engine-worker.js` with
 *   standard browser `CryptoKey` IndexedDB wrapping and OPFS `pagehide` release.
 */
export function resolveCapacitorStorageHostOptions(
  input: CapacitorStorageHostOptionsInput,
): Pick<
  AppHostConfigOptions,
  | "createEngineClient"
  | "createLocalKeyringManifestStore"
  | "createWrappingKeyKeystore"
  | "deleteEngineDatabase"
  | "engineIdentityKeys"
  | "releaseDatabaseOnPageHide"
  | "storagePersistence"
> {
  const {
    isNativePlatform,
    platform,
    plugin,
    transparencyTrustManifestJson,
    useNativeEngine,
    useNativeKeystore,
  } = input;
  const withManifest = (
    options: Parameters<typeof createCapacitorWebEngineClient>[0],
  ) =>
    transparencyTrustManifestJson !== undefined
      ? { ...options, transparencyTrustManifestJson }
      : options;

  return {
    createEngineClient: useNativeEngine
      ? (options) =>
          createCapacitorNativeEngineClient(plugin, withManifest(options))
      : (options) => createCapacitorWebEngineClient(withManifest(options)),
    deleteEngineDatabase: useNativeEngine
      ? (options) => deleteCapacitorNativeEngineDatabase(plugin, options)
      : deleteCapacitorWebEngineDatabase,
    engineIdentityKeys: useNativeEngine
      ? createCapacitorNativeEngineIdentityKeys(plugin)
      : createCapacitorWebEngineIdentityKeys(),
    ...resolveCapacitorKeyringHostOptions({
      isNativePlatform,
      platform,
      plugin,
      useNativeKeystore,
    }),
    // Native installs run in-process on `libtearleads_native` and hold no OPFS
    // WebWorker handles; only the browser dev shell releases OPFS handles on
    // `pagehide`.
    releaseDatabaseOnPageHide: !useNativeEngine,
    // Force persistent storage: iOS WKWebView omits
    // navigator.storage.getDirectory on the main thread, so auto-detection
    // would otherwise fall back to ephemeral memory storage.
    storagePersistence: PERSISTENT_STORAGE_POLICY,
  };
}
