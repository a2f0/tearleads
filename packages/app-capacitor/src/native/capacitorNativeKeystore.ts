import {
  type LocalKeyringScope,
  type LocalSecretContext,
  localKeyringScopeKey,
  normalizeLocalKeyringScope,
  type UnwrapLocalSecretInput,
  WRAPPED_LOCAL_SECRET_FORMAT,
  type WrapLocalSecretInput,
  type WrappedLocalSecretEnvelope,
  type WrappingKeyHandle,
  type WrappingKeyKeystore,
} from "@tearleads/client-sdk";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import type { TearleadsEnginePlugin } from "./tearleadsEnginePlugin";

export const CAPACITOR_IOS_KEYCHAIN_PROVIDER = "ios-keychain";
export const CAPACITOR_ANDROID_KEYSTORE_PROVIDER = "android-keystore";
const AES_GCM_ALGORITHM = "aes-256-gcm";
const UTF8_ENCODER = new TextEncoder();

export type CapacitorNativeKeystoreProvider =
  | typeof CAPACITOR_IOS_KEYCHAIN_PROVIDER
  | typeof CAPACITOR_ANDROID_KEYSTORE_PROVIDER;

function canonicalContextJson(context: LocalSecretContext): string {
  if (context.purpose.trim().length === 0) {
    throw new Error("Local key purpose must be a non-empty string.");
  }
  return JSON.stringify({
    purpose: context.purpose,
    scope: normalizeLocalKeyringScope(context.scope),
  });
}

async function computeScopeHash(scope: LocalKeyringScope): Promise<string> {
  const normalized = normalizeLocalKeyringScope(scope);
  const material = UTF8_ENCODER.encode(
    `tearleads.local-wrapping-key.v1.${localKeyringScopeKey(normalized)}`,
  );
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", material),
  );
  let hex = "";
  for (const byte of digest) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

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

function copyBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(bytes.byteLength);
  out.set(bytes);
  return out;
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
  return {
    provider,

    async deleteWrappingKey(scope: LocalKeyringScope): Promise<void> {
      const scopeHash = await computeScopeHash(scope);
      await plugin.keystoreDelete({ scopeHash });
    },

    async getOrCreateWrappingKey(
      scope: LocalKeyringScope,
    ): Promise<WrappingKeyHandle> {
      const scopeHash = await computeScopeHash(scope);
      const response = await plugin.keystoreEnsure({ scopeHash });
      const keyId = readRequiredString(response, "keyId");
      const returnedProvider = readRequiredString(response, "provider");
      if (returnedProvider !== provider) {
        throw new Error(
          `Unexpected Capacitor keystore provider: ${returnedProvider}`,
        );
      }
      return { keyId, provider };
    },

    async unwrapSecret({
      context,
      envelope,
    }: UnwrapLocalSecretInput): Promise<Uint8Array<ArrayBuffer>> {
      if (envelope.format !== WRAPPED_LOCAL_SECRET_FORMAT) {
        throw new Error("Wrapped local secret envelope format is unsupported.");
      }
      if (envelope.version !== 1) {
        throw new Error(
          "Wrapped local secret envelope version is unsupported.",
        );
      }
      if (envelope.provider !== provider) {
        throw new Error("Wrapped local secret provider is unsupported.");
      }
      if (envelope.algorithm !== AES_GCM_ALGORITHM) {
        throw new Error("Wrapped local secret algorithm is unsupported.");
      }
      if (!envelope.iv) {
        throw new Error("Wrapped local secret IV is required.");
      }
      const expectedContextJson = canonicalContextJson(context);
      if (canonicalContextJson(envelope.context) !== expectedContextJson) {
        throw new Error("Wrapped local secret context does not match.");
      }
      const response = await plugin.keystoreUnwrap({
        aadBase64: bytesToBase64(UTF8_ENCODER.encode(expectedContextJson)),
        ciphertextBase64: envelope.ciphertext,
        ivBase64: envelope.iv,
        keyId: envelope.keyId,
      });
      const plaintextBase64 = readBase64Field(response, "plaintextBase64");
      return copyBytes(base64ToBytes(plaintextBase64));
    },

    async wrapSecret({
      context,
      handle,
      plaintext,
    }: WrapLocalSecretInput): Promise<WrappedLocalSecretEnvelope> {
      if (handle.provider !== provider) {
        throw new Error("Wrapping key handle provider is unsupported.");
      }
      const normalizedScope = normalizeLocalKeyringScope(context.scope);
      const normalizedContext: LocalSecretContext = {
        purpose: context.purpose,
        scope: normalizedScope,
      };
      const aadJson = canonicalContextJson(normalizedContext);
      const response = await plugin.keystoreWrap({
        aadBase64: bytesToBase64(UTF8_ENCODER.encode(aadJson)),
        keyId: handle.keyId,
        plaintextBase64: bytesToBase64(plaintext),
      });
      const algorithm = readRequiredString(response, "algorithm");
      const ciphertext = readRequiredString(response, "ciphertextBase64");
      const iv = readRequiredString(response, "ivBase64");
      const keyId = readRequiredString(response, "keyId");
      const returnedProvider = readRequiredString(response, "provider");
      if (returnedProvider !== provider || algorithm !== AES_GCM_ALGORITHM) {
        throw new Error("Unexpected Capacitor keystore wrap response.");
      }
      return {
        algorithm,
        ciphertext,
        context: normalizedContext,
        format: WRAPPED_LOCAL_SECRET_FORMAT,
        iv,
        keyId,
        provider,
        version: 1,
        wrappedAt: new Date().toISOString(),
      };
    },
  };
}
