import {
  createIndexedDbWrappingKeyKeystore,
  createNativeBridgeWrappingKeyKeystore,
  type NativeBridgeKeystoreTransport,
  type WrappingKeyKeystore,
} from "@tearleads/client-sdk";
import {
  ELECTROBUN_NATIVE_KEYSTORE_DELETE_PATH,
  ELECTROBUN_NATIVE_KEYSTORE_ENSURE_PATH,
  ELECTROBUN_NATIVE_KEYSTORE_UNWRAP_PATH,
  ELECTROBUN_NATIVE_KEYSTORE_WRAP_PATH,
} from "../nativeBridgeProtocol";
import type { ElectrobunNativeBridgeClient } from "./nativeBridgeClient";

const ELECTROBUN_OS_KEYCHAIN_PROVIDER = "electrobun-os-keychain";
const LEGACY_BROWSER_INDEXED_DB_PROVIDER = "browser-indexeddb";

export interface ElectrobunNativeKeystoreOptions {
  /** Override IndexedDB factory used only during lazy legacy manifest migration. */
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
      await bridge.postJson(ELECTROBUN_NATIVE_KEYSTORE_DELETE_PATH, {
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
