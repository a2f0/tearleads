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
import {
  ELECTROBUN_NATIVE_KEYSTORE_DELETE_PATH,
  ELECTROBUN_NATIVE_KEYSTORE_ENSURE_PATH,
  ELECTROBUN_NATIVE_KEYSTORE_UNWRAP_PATH,
  ELECTROBUN_NATIVE_KEYSTORE_WRAP_PATH,
} from "../nativeBridgeProtocol";
import type { ElectrobunNativeBridgeClient } from "./nativeBridgeClient";

const ELECTROBUN_OS_KEYCHAIN_PROVIDER = "electrobun-os-keychain";
const AES_GCM_ALGORITHM = "aes-256-gcm";
const UTF8_ENCODER = new TextEncoder();

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function decodeBase64(encoded: string): Uint8Array<ArrayBuffer> {
  const binary = atob(encoded);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    out[index] = binary.charCodeAt(index);
  }
  return out;
}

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
    throw new Error(`Malformed native keystore response (missing ${field}).`);
  }
  const raw = Reflect.get(value, field);
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error(`Malformed native keystore response (${field}).`);
  }
  return raw;
}

function readOptionalBase64Field(value: unknown, field: string): string {
  if (typeof value !== "object" || value === null) {
    throw new Error(`Malformed native keystore response (missing ${field}).`);
  }
  const raw = Reflect.get(value, field);
  if (typeof raw !== "string") {
    throw new Error(`Malformed native keystore response (${field}).`);
  }
  return raw;
}

async function ensureElectrobunWrappingKey(
  bridgeClient: ElectrobunNativeBridgeClient,
  scope: LocalKeyringScope,
): Promise<WrappingKeyHandle> {
  const scopeHash = await computeScopeHash(scope);
  const response = await bridgeClient.postJson(
    ELECTROBUN_NATIVE_KEYSTORE_ENSURE_PATH,
    { scopeHash },
  );
  const keyId = readRequiredString(response, "keyId");
  const provider = readRequiredString(response, "provider");
  if (provider !== ELECTROBUN_OS_KEYCHAIN_PROVIDER) {
    throw new Error(
      `Unexpected Electrobun native keystore provider: ${provider}`,
    );
  }
  return { keyId, provider };
}

async function unwrapElectrobunSecret(
  bridgeClient: ElectrobunNativeBridgeClient,
  { context, envelope }: UnwrapLocalSecretInput,
): Promise<Uint8Array<ArrayBuffer>> {
  if (envelope.format !== WRAPPED_LOCAL_SECRET_FORMAT) {
    throw new Error("Wrapped local secret envelope format is unsupported.");
  }
  if (envelope.version !== 1) {
    throw new Error("Wrapped local secret envelope version is unsupported.");
  }
  if (envelope.provider !== ELECTROBUN_OS_KEYCHAIN_PROVIDER) {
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
  const response = await bridgeClient.postJson(
    ELECTROBUN_NATIVE_KEYSTORE_UNWRAP_PATH,
    {
      aadBase64: encodeBase64(UTF8_ENCODER.encode(expectedContextJson)),
      ciphertextBase64: envelope.ciphertext,
      ivBase64: envelope.iv,
      keyId: envelope.keyId,
    },
  );
  const plaintextBase64 = readOptionalBase64Field(response, "plaintextBase64");
  return decodeBase64(plaintextBase64);
}

async function wrapElectrobunSecret(
  bridgeClient: ElectrobunNativeBridgeClient,
  { context, handle, plaintext }: WrapLocalSecretInput,
): Promise<WrappedLocalSecretEnvelope> {
  if (handle.provider !== ELECTROBUN_OS_KEYCHAIN_PROVIDER) {
    throw new Error("Wrapping key handle provider is unsupported.");
  }
  const normalizedScope = normalizeLocalKeyringScope(context.scope);
  const normalizedContext: LocalSecretContext = {
    purpose: context.purpose,
    scope: normalizedScope,
  };
  const aadJson = canonicalContextJson(normalizedContext);
  const response = await bridgeClient.postJson(
    ELECTROBUN_NATIVE_KEYSTORE_WRAP_PATH,
    {
      aadBase64: encodeBase64(UTF8_ENCODER.encode(aadJson)),
      keyId: handle.keyId,
      plaintextBase64: encodeBase64(plaintext),
    },
  );
  const algorithm = readRequiredString(response, "algorithm");
  const ciphertext = readRequiredString(response, "ciphertextBase64");
  const iv = readRequiredString(response, "ivBase64");
  const keyId = readRequiredString(response, "keyId");
  const provider = readRequiredString(response, "provider");
  if (
    provider !== ELECTROBUN_OS_KEYCHAIN_PROVIDER ||
    algorithm !== AES_GCM_ALGORITHM
  ) {
    throw new Error("Unexpected Electrobun native keystore wrap response.");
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
}

/**
 * Renderer-side {@link WrappingKeyKeystore} delegating key storage and
 * AES-256-GCM wrapping to the Bun main process's OS Keychain / Credential
 * Manager bridge. Wrapping key bytes never enter the WebView process.
 */
export function createElectrobunNativeKeystore(
  bridgeClient: ElectrobunNativeBridgeClient,
): WrappingKeyKeystore {
  return {
    deleteWrappingKey: async (scope) => {
      const scopeHash = await computeScopeHash(scope);
      await bridgeClient.postJsonNoContent(
        ELECTROBUN_NATIVE_KEYSTORE_DELETE_PATH,
        { scopeHash },
      );
    },
    getOrCreateWrappingKey: (scope) =>
      ensureElectrobunWrappingKey(bridgeClient, scope),
    provider: ELECTROBUN_OS_KEYCHAIN_PROVIDER,
    unwrapSecret: (input) => unwrapElectrobunSecret(bridgeClient, input),
    wrapSecret: (input) => wrapElectrobunSecret(bridgeClient, input),
  };
}
