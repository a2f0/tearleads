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

export function capacitorManifestScopeHash(
  scope: LocalKeyringScope,
): Promise<string> {
  return localKeyringManifestScopeHash(scope);
}

/**
 * Capacitor {@link LocalKeyringManifestStore} persisted in native app storage
 * (`Application Support/tearleads/keyring/` on iOS,
 * `noBackupFilesDir/tearleads/keyring/` on Android) via `TearleadsEngine`.
 */
export function createCapacitorNativeLocalKeyringManifestStore(
  plugin: CapacitorNativeManifestPlugin,
): LocalKeyringManifestStore {
  return createNativeBridgeLocalKeyringManifestStore({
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
