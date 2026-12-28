import {
  createNativeBridgeLocalKeyringManifestStore,
  type LocalKeyringManifestStore,
  type LocalKeyringScope,
  localKeyringManifestScopeHash,
} from "@tearleads/client-sdk";
import type { TearleadsEnginePlugin } from "./tearleadsEnginePlugin";

export type CapacitorNativeManifestPlugin = Pick<
  TearleadsEnginePlugin,
  "manifestCreateIfAbsent" | "manifestDelete" | "manifestLoad" | "manifestSave"
>;

export interface CapacitorNativeManifestStoreOptions {
  /**
   * Optional override for lazy legacy WebView manifest migration (used in tests
   * or custom shells). When omitted, lazily instantiates the browser IndexedDB /
   * localStorage manifest store only when needed.
   */
  readonly createLegacyManifestStore?:
    | (() => LocalKeyringManifestStore)
    | undefined;
  /**
   * Maximum milliseconds best-effort legacy WebView cleanup (after save,
   * migration, or native-hit retry) waits before continuing (default 1500ms).
   */
  readonly legacyCleanupTimeoutMs?: number | undefined;
}

export function capacitorManifestScopeHash(
  scope: LocalKeyringScope,
): Promise<string> {
  return localKeyringManifestScopeHash(scope);
}

/**
 * Capacitor {@link LocalKeyringManifestStore} persisted in native app storage
 * (`Application Support/tearleads/keyring/` on iOS,
 * `noBackupFilesDir/tearleads/keyring/` on Android) via `TearleadsEngine`.
 *
 * Pre-existing WebView IndexedDB / localStorage manifests are migrated lazily
 * on first read or creation via atomic `manifestCreateIfAbsent` and then
 * cleaned up from the legacy store so WebView origin eviction can no longer
 * lose local keyring manifests.
 */
export function createCapacitorNativeLocalKeyringManifestStore(
  plugin: CapacitorNativeManifestPlugin,
  options?: CapacitorNativeManifestStoreOptions,
): LocalKeyringManifestStore {
  return createNativeBridgeLocalKeyringManifestStore({
    createLegacyManifestStore: options?.createLegacyManifestStore,
    legacyCleanupTimeoutMs: options?.legacyCleanupTimeoutMs,
    storeLabel: "Capacitor",
    transport: {
      createIfAbsent: (input) => plugin.manifestCreateIfAbsent(input),
      delete: async (scopeHash) => {
        await plugin.manifestDelete({ scopeHash });
      },
      load: (scopeHash) => plugin.manifestLoad({ scopeHash }),
      save: async (input) => {
        await plugin.manifestSave(input);
      },
    },
  });
}
