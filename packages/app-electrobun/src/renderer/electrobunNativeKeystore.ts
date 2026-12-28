import {
  createIndexedDbWrappingKeyKeystore,
  createNativeBridgeWrappingKeyKeystore,
  type NativeBridgeKeystoreTransport,
  type WrappedLocalSecretEnvelope,
  type WrappingKeyKeystore,
} from "@tearleads/client-sdk";
import type { AppHostConfigOptions } from "app/host/AppHostConfig";
import {
  ELECTROBUN_NATIVE_KEYSTORE_DELETE_PATH,
  ELECTROBUN_NATIVE_KEYSTORE_ENSURE_PATH,
  ELECTROBUN_NATIVE_KEYSTORE_UNWRAP_PATH,
  ELECTROBUN_NATIVE_KEYSTORE_WRAP_PATH,
} from "../nativeBridgeProtocol";
import { createElectrobunNativeLocalKeyringManifestStore } from "./electrobunNativeManifestStore";
import type { ElectrobunNativeBridgeClient } from "./nativeBridgeClient";

const ELECTROBUN_OS_KEYCHAIN_PROVIDER = "electrobun-os-keychain";
const ELECTROBUN_HEADLESS_CRYPTO_KEY_PROVIDER =
  "electrobun-indexeddb-cryptokey";
const ELECTROBUN_HEADLESS_CRYPTO_KEY_DATABASE =
  "tearleads-local-keyring-cryptokey";
const LEGACY_BROWSER_INDEXED_DB_PROVIDER = "browser-indexeddb";

export interface ElectrobunNativeKeystoreOptions {
  /** Override IndexedDB factory used only during lazy legacy manifest migration. */
  readonly legacyIndexedDB?: IDBFactory | undefined;
}

export interface ElectrobunHeadlessKeystoreOptions {
  readonly indexedDB?: IDBFactory | undefined;
  readonly legacyIndexedDB?: IDBFactory | undefined;
}

function readRequiredString(
  payload: unknown,
  field: string,
  operation: string,
): string {
  if (typeof payload !== "object" || payload === null) {
    throw new Error(`Invalid Electrobun keystore ${operation} response.`);
  }
  const value = Reflect.get(payload, field);
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(
      `Invalid Electrobun keystore ${operation} response: missing ${field}.`,
    );
  }
  return value;
}

function readBase64String(
  payload: unknown,
  field: string,
  operation: string,
): string {
  if (typeof payload !== "object" || payload === null) {
    throw new Error(`Invalid Electrobun keystore ${operation} response.`);
  }
  const value = Reflect.get(payload, field);
  if (typeof value !== "string") {
    throw new Error(
      `Invalid Electrobun keystore ${operation} response: missing ${field}.`,
    );
  }
  return value;
}

function createElectrobunKeystoreTransport(
  bridge: ElectrobunNativeBridgeClient,
): NativeBridgeKeystoreTransport {
  return {
    async delete(scopeHash) {
      await bridge.postJsonNoContent(ELECTROBUN_NATIVE_KEYSTORE_DELETE_PATH, {
        scopeHash,
      });
    },
    async ensure(scopeHash) {
      const response = await bridge.postJson(
        ELECTROBUN_NATIVE_KEYSTORE_ENSURE_PATH,
        { scopeHash },
      );
      return {
        keyId: readRequiredString(response, "keyId", "ensure"),
        provider: readRequiredString(response, "provider", "ensure"),
      };
    },
    async unwrap({ aadBase64, ciphertextBase64, ivBase64, keyId }) {
      const response = await bridge.postJson(
        ELECTROBUN_NATIVE_KEYSTORE_UNWRAP_PATH,
        { aadBase64, ciphertextBase64, ivBase64, keyId },
      );
      return {
        plaintextBase64: readBase64String(
          response,
          "plaintextBase64",
          "unwrap",
        ),
      };
    },
    async wrap({ aadBase64, keyId, plaintextBase64 }) {
      const response = await bridge.postJson(
        ELECTROBUN_NATIVE_KEYSTORE_WRAP_PATH,
        { aadBase64, keyId, plaintextBase64 },
      );
      return {
        algorithm: readRequiredString(response, "algorithm", "wrap"),
        ciphertextBase64: readRequiredString(
          response,
          "ciphertextBase64",
          "wrap",
        ),
        ivBase64: readRequiredString(response, "ivBase64", "wrap"),
        keyId: readRequiredString(response, "keyId", "wrap"),
        provider: readRequiredString(response, "provider", "wrap"),
      };
    },
  };
}

/**
 * Renderer-side `WrappingKeyKeystore` backed by the Electrobun Bun main process
 * OS Keychain / Credential Manager / Secret Service bridge. Raw wrapping-key
 * bytes stay strictly inside the Bun/Rust host process and never cross into the
 * WebView. Pre-existing `browser-indexeddb` raw-bytes manifests are unwrapped
 * lazily on first open and transparently re-wrapped onto the OS keychain.
 */
export function createElectrobunNativeKeystore(
  bridge: ElectrobunNativeBridgeClient,
  options?: ElectrobunNativeKeystoreOptions,
): WrappingKeyKeystore {
  return createNativeBridgeWrappingKeyKeystore({
    legacyKeystore: {
      create: () =>
        createIndexedDbWrappingKeyKeystore({
          indexedDB: options?.legacyIndexedDB,
          keyMaterialStorage: "raw-bytes",
        }),
      provider: LEGACY_BROWSER_INDEXED_DB_PROVIDER,
    },
    provider: ELECTROBUN_OS_KEYCHAIN_PROVIDER,
    transport: createElectrobunKeystoreTransport(bridge),
  });
}

/**
 * Headless Linux fallback keystore when D-Bus Secret Service is unavailable.
 * Stores fresh wrapping keys as non-extractable `CryptoKey`s in Chromium CEF
 * IndexedDB while lazily unwrapping and upgrading any pre-existing `raw-bytes`
 * `browser-indexeddb` manifests (plain or PIN-locked) from earlier Electrobun
 * builds.
 */
export function createElectrobunHeadlessCryptoKeyKeystore(
  options?: ElectrobunHeadlessKeystoreOptions,
): WrappingKeyKeystore {
  const primary = createIndexedDbWrappingKeyKeystore({
    databaseName: ELECTROBUN_HEADLESS_CRYPTO_KEY_DATABASE,
    indexedDB: options?.indexedDB,
    keyMaterialStorage: "crypto-key",
    provider: ELECTROBUN_HEADLESS_CRYPTO_KEY_PROVIDER,
  });
  let legacyInstance: WrappingKeyKeystore | null = null;
  const getLegacy = (): WrappingKeyKeystore => {
    if (!legacyInstance) {
      legacyInstance = createIndexedDbWrappingKeyKeystore({
        indexedDB: options?.legacyIndexedDB ?? options?.indexedDB,
        keyMaterialStorage: "raw-bytes",
      });
    }
    return legacyInstance;
  };
  const isLegacyEnvelope = (envelope: WrappedLocalSecretEnvelope): boolean =>
    envelope.provider === LEGACY_BROWSER_INDEXED_DB_PROVIDER;

  return {
    provider: ELECTROBUN_HEADLESS_CRYPTO_KEY_PROVIDER,
    close() {
      primary.close?.();
      const legacy = legacyInstance;
      legacyInstance = null;
      legacy?.close?.();
    },
    async cleanupMigratedWrappingKey(scope, envelope) {
      if (isLegacyEnvelope(envelope)) {
        await getLegacy().deleteWrappingKey(scope);
      }
    },
    deleteWrappingKey: (scope) => primary.deleteWrappingKey(scope),
    getOrCreateWrappingKey: (scope) => primary.getOrCreateWrappingKey(scope),
    needsRewrap: isLegacyEnvelope,
    unwrapSecret(input) {
      if (isLegacyEnvelope(input.envelope)) {
        return getLegacy().unwrapSecret(input);
      }
      return primary.unwrapSecret(input);
    },
    wrapSecret: (input) => primary.wrapSecret(input),
  };
}

/**
 * Resolves the local-keyring host options for Electrobun boot:
 * - OS keystore enabled (macOS, Windows, desktop Linux): wraps in the Bun main
 *   process via OS Keychain / Credential Manager / Secret Service and persists
 *   manifests in native desktop app-data storage
 *   (`Utils.paths.userData/native-keyring/`) via the Bun bridge, lazily
 *   migrating and cleaning up pre-upgrade `raw-bytes` keys and WebView
 *   IndexedDB manifests.
 * - Headless Linux without D-Bus Secret Service: wraps with non-extractable
 *   `CryptoKey`s in Chromium CEF IndexedDB and keeps manifests in IndexedDB
 *   beside those keys so clearing or evicting the WebView origin resets both
 *   atomically instead of stranding an un-unwrappable native manifest.
 */
export function resolveElectrobunKeyringHostOptions(input: {
  readonly bridgeClient: ElectrobunNativeBridgeClient;
  readonly useNativeKeystore: boolean;
}): Pick<
  AppHostConfigOptions,
  "createLocalKeyringManifestStore" | "createWrappingKeyKeystore"
> {
  const bridge = input.bridgeClient;
  if (input.useNativeKeystore) {
    return {
      createLocalKeyringManifestStore: () =>
        createElectrobunNativeLocalKeyringManifestStore(bridge),
      createWrappingKeyKeystore: () => createElectrobunNativeKeystore(bridge),
    };
  }
  return {
    createWrappingKeyKeystore: () =>
      createElectrobunHeadlessCryptoKeyKeystore(),
  };
}
