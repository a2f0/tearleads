import {
  createNativeBridgeWrappingKeyKeystore,
  type NativeBridgeKeystoreTransport,
  type WrappingKeyKeystore,
} from "@tearleads/client-sdk";
import type { AppHostConfigOptions } from "app/host/AppHostConfig";
import { createCapacitorNativeLocalKeyringManifestStore } from "./capacitorNativeManifestStore";
import type { TearleadsEnginePlugin } from "./tearleadsEnginePlugin";

export const CAPACITOR_IOS_KEYCHAIN_PROVIDER = "ios-keychain";
export const CAPACITOR_ANDROID_KEYSTORE_PROVIDER = "android-keystore";

export type CapacitorNativeKeystoreProvider =
  | typeof CAPACITOR_IOS_KEYCHAIN_PROVIDER
  | typeof CAPACITOR_ANDROID_KEYSTORE_PROVIDER;

function readRequiredString(value: unknown, field: string): string {
  if (typeof value !== "object" || value === null) {
    throw new Error(
      `Malformed Capacitor keystore response (missing ${field}).`,
    );
  }
  const raw = Reflect.get(value, field);
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error(`Malformed Capacitor keystore response (${field}).`);
  }
  return raw;
}

function readBase64Field(value: unknown, field: string): string {
  if (typeof value !== "object" || value === null) {
    throw new Error(
      `Malformed Capacitor keystore response (missing ${field}).`,
    );
  }
  const raw = Reflect.get(value, field);
  if (typeof raw !== "string") {
    throw new Error(`Malformed Capacitor keystore response (${field}).`);
  }
  return raw;
}

/**
 * Resolves the native keystore provider label for the active Capacitor mobile
 * platform (`"ios-keychain"` on iOS, `"android-keystore"` on Android).
 */
export function resolveCapacitorKeystoreProvider(
  platform: string,
): CapacitorNativeKeystoreProvider {
  if (platform === "ios") {
    return CAPACITOR_IOS_KEYCHAIN_PROVIDER;
  }
  if (platform === "android") {
    return CAPACITOR_ANDROID_KEYSTORE_PROVIDER;
  }
  throw new Error(
    `Native OS keystore is unsupported on Capacitor platform: ${platform}`,
  );
}

function createCapacitorKeystoreTransport(
  plugin: TearleadsEnginePlugin,
): NativeBridgeKeystoreTransport {
  return {
    async delete(scopeHash) {
      await plugin.keystoreDelete({ scopeHash });
    },
    async ensure(scopeHash) {
      const response = await plugin.keystoreEnsure({ scopeHash });
      return {
        keyId: readRequiredString(response, "keyId"),
        provider: readRequiredString(response, "provider"),
      };
    },
    async unwrap({ aadBase64, ciphertextBase64, ivBase64, keyId }) {
      const response = await plugin.keystoreUnwrap({
        aadBase64,
        ciphertextBase64,
        ivBase64,
        keyId,
      });
      return {
        plaintextBase64: readBase64Field(response, "plaintextBase64"),
      };
    },
    async wrap({ aadBase64, keyId, plaintextBase64 }) {
      const response = await plugin.keystoreWrap({
        aadBase64,
        keyId,
        plaintextBase64,
      });
      return {
        algorithm: readRequiredString(response, "algorithm"),
        ciphertextBase64: readRequiredString(response, "ciphertextBase64"),
        ivBase64: readRequiredString(response, "ivBase64"),
        keyId: readRequiredString(response, "keyId"),
        provider: readRequiredString(response, "provider"),
      };
    },
  };
}

/**
 * Capacitor {@link WrappingKeyKeystore} backed by iOS Keychain
 * (`SecItem*` + CryptoKit AES-256-GCM) or Android Keystore (`AndroidKeyStore`
 * hardware-backed non-extractable AES-256-GCM). Raw wrapping-key bytes never
 * enter the WebView.
 */
export function createCapacitorNativeKeystore(
  plugin: TearleadsEnginePlugin,
  provider: CapacitorNativeKeystoreProvider,
): WrappingKeyKeystore {
  return createNativeBridgeWrappingKeyKeystore({
    provider,
    transport: createCapacitorKeystoreTransport(plugin),
  });
}

/**
 * Resolves the local-keyring host options for Capacitor boot:
 * - Native mobile (`isNativePlatform: true`): requires iOS Keychain / Android
 *   Keystore `WrappingKeyKeystore` (keeping PIN locking enabled) and fails
 *   closed if unavailable.
 * - Non-native browser dev shell (`isNativePlatform: false`): omits
 *   `createWrappingKeyKeystore` to use standard non-extractable `CryptoKey`
 *   IndexedDB wrapping.
 */
export function resolveCapacitorKeyringHostOptions(input: {
  readonly isNativePlatform: boolean;
  readonly platform: string;
  readonly plugin: TearleadsEnginePlugin;
  readonly useNativeKeystore: boolean;
}): Pick<
  AppHostConfigOptions,
  "createLocalKeyringManifestStore" | "createWrappingKeyKeystore"
> {
  if (input.useNativeKeystore) {
    const provider = resolveCapacitorKeystoreProvider(input.platform);
    return {
      createLocalKeyringManifestStore: () =>
        createCapacitorNativeLocalKeyringManifestStore(input.plugin),
      createWrappingKeyKeystore: () =>
        createCapacitorNativeKeystore(input.plugin, provider),
    };
  }
  if (input.isNativePlatform) {
    throw new Error("Native OS keystore is required on mobile platforms.");
  }
  return {};
}
