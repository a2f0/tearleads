import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { assertUnwrappableAesGcmEnvelope } from "./aesGcmWrapping";
import {
  assertEnvelopeContextMatches,
  assertWrappedLocalSecretEnvelope,
} from "./envelope";
import { assertNonEmptyString, copyBytes } from "./primitives";
import {
  localSecretAdditionalData,
  localWrappingKeyScopeHash,
  normalizeLocalKeyringScope,
} from "./scope";
import {
  type LocalKeyringScope,
  type LocalSecretContext,
  type UnwrapLocalSecretInput,
  WRAPPED_LOCAL_SECRET_FORMAT,
  type WrapLocalSecretInput,
  type WrappedLocalSecretEnvelope,
  type WrappingKeyHandle,
  type WrappingKeyKeystore,
} from "./types";

const AES_GCM_ALGORITHM = "aes-256-gcm";
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;

export interface NativeBridgeKeystoreEnsureResult {
  readonly keyId: string;
  readonly provider: string;
}

export interface NativeBridgeKeystoreWrapResult {
  readonly algorithm: string;
  readonly ciphertextBase64: string;
  readonly ivBase64: string;
  readonly keyId: string;
  readonly provider: string;
}

export interface NativeBridgeKeystoreUnwrapResult {
  readonly plaintextBase64: string;
}

/**
 * Host-supplied native bridge operations for an OS-backed AES-256-GCM wrapping
 * key (macOS Keychain, Windows Credential Manager, Linux Secret Service, iOS
 * Keychain, Android Keystore). Raw wrapping-key bytes stay strictly inside the
 * native host process and never cross into the WebView.
 */
export interface NativeBridgeKeystoreTransport {
  delete(scopeHash: string): Promise<void>;
  ensure(scopeHash: string): Promise<NativeBridgeKeystoreEnsureResult>;
  unwrap(input: {
    readonly aadBase64: string;
    readonly ciphertextBase64: string;
    readonly ivBase64: string;
    readonly keyId: string;
  }): Promise<NativeBridgeKeystoreUnwrapResult>;
  wrap(input: {
    readonly aadBase64: string;
    readonly keyId: string;
    readonly plaintextBase64: string;
  }): Promise<NativeBridgeKeystoreWrapResult>;
}

/**
 * Optional lazy legacy keystore used solely to unwrap pre-existing manifests
 * during transparent upgrade migration onto the native OS keystore. `create()`
 * is never invoked unless an envelope matching `provider` is encountered.
 */
export interface LegacyWrappingKeyKeystoreFallback {
  readonly create: () => WrappingKeyKeystore;
  readonly provider: string;
}

export interface NativeBridgeWrappingKeyKeystoreOptions {
  readonly legacyKeystore?: LegacyWrappingKeyKeystoreFallback | undefined;
  readonly provider: string;
  readonly transport: NativeBridgeKeystoreTransport;
}

function normalizeSecretContext(
  context: LocalSecretContext,
): LocalSecretContext {
  assertNonEmptyString(context.purpose, "Local key purpose");
  return {
    purpose: context.purpose,
    scope: normalizeLocalKeyringScope(context.scope),
  };
}

function decodeBase64Field(
  encoded: string,
  label: string,
  allowEmpty = false,
): Uint8Array {
  if (!allowEmpty && encoded.trim().length === 0) {
    throw new Error(`${label} must be non-empty base64.`);
  }
  try {
    return base64ToBytes(encoded);
  } catch (error) {
    throw new Error(`${label} must be valid base64.`, { cause: error });
  }
}

function assertValidAesGcmFields(ivBase64: string, ciphertextBase64: string) {
  const iv = decodeBase64Field(ivBase64, "Wrapped local secret IV");
  if (iv.byteLength !== AES_GCM_IV_BYTES) {
    throw new Error(
      `Wrapped local secret IV must be ${AES_GCM_IV_BYTES} bytes.`,
    );
  }
  const ciphertext = decodeBase64Field(
    ciphertextBase64,
    "Wrapped local secret ciphertext",
  );
  if (ciphertext.byteLength < AES_GCM_TAG_BYTES) {
    throw new Error(
      "Wrapped local secret ciphertext must include an AES-GCM authentication tag.",
    );
  }
}

class NativeBridgeWrappingKeyKeystore implements WrappingKeyKeystore {
  readonly provider: string;
  private readonly legacyKeystore: LegacyWrappingKeyKeystoreFallback | null;
  private legacyKeystoreInstance: WrappingKeyKeystore | null = null;
  private readonly transport: NativeBridgeKeystoreTransport;

  constructor(options: NativeBridgeWrappingKeyKeystoreOptions) {
    assertNonEmptyString(options.provider, "Native keystore provider");
    if (options.legacyKeystore) {
      assertNonEmptyString(
        options.legacyKeystore.provider,
        "Legacy keystore provider",
      );
      if (options.legacyKeystore.provider === options.provider) {
        throw new Error(
          "Legacy keystore provider must differ from native keystore provider.",
        );
      }
    }
    this.provider = options.provider;
    this.transport = options.transport;
    this.legacyKeystore = options.legacyKeystore ?? null;
  }

  close(): void {
    const legacy = this.legacyKeystoreInstance;
    this.legacyKeystoreInstance = null;
    legacy?.close?.();
  }

  async cleanupMigratedWrappingKey(
    scope: LocalKeyringScope,
    envelope: WrappedLocalSecretEnvelope,
  ): Promise<void> {
    if (!this.needsRewrap(envelope)) {
      return;
    }
    await this.getOrCreateLegacyKeystore().deleteWrappingKey(scope);
  }

  async deleteWrappingKey(scope: LocalKeyringScope): Promise<void> {
    const scopeHash = await localWrappingKeyScopeHash(
      normalizeLocalKeyringScope(scope),
    );
    await this.transport.delete(scopeHash);
  }

  async getOrCreateWrappingKey(
    scope: LocalKeyringScope,
  ): Promise<WrappingKeyHandle> {
    const scopeHash = await localWrappingKeyScopeHash(
      normalizeLocalKeyringScope(scope),
    );
    const ensured = await this.transport.ensure(scopeHash);
    assertNonEmptyString(ensured.keyId, "Native keystore key id");
    if (ensured.provider !== this.provider) {
      throw new Error(
        `Unexpected native keystore provider: ${ensured.provider}`,
      );
    }
    return { keyId: ensured.keyId, provider: this.provider };
  }

  needsRewrap(envelope: WrappedLocalSecretEnvelope): boolean {
    return (
      this.legacyKeystore !== null &&
      envelope.provider === this.legacyKeystore.provider
    );
  }

  async unwrapSecret({
    context,
    envelope,
  }: UnwrapLocalSecretInput): Promise<Uint8Array<ArrayBuffer>> {
    assertWrappedLocalSecretEnvelope(envelope);
    assertEnvelopeContextMatches({
      actual: envelope.context,
      expected: context,
    });
    if (this.needsRewrap(envelope)) {
      return this.getOrCreateLegacyKeystore().unwrapSecret({
        context,
        envelope,
      });
    }
    const iv = assertUnwrappableAesGcmEnvelope({
      algorithm: AES_GCM_ALGORITHM,
      context,
      envelope,
      provider: this.provider,
    });
    assertValidAesGcmFields(iv, envelope.ciphertext);

    const normalizedContext = normalizeSecretContext(context);
    const response = await this.transport.unwrap({
      aadBase64: bytesToBase64(localSecretAdditionalData(normalizedContext)),
      ciphertextBase64: envelope.ciphertext,
      ivBase64: iv,
      keyId: envelope.keyId,
    });
    return copyBytes(
      decodeBase64Field(
        response.plaintextBase64,
        "Native keystore unwrap plaintext",
        true,
      ),
    );
  }

  async wrapSecret({
    context,
    handle,
    plaintext,
  }: WrapLocalSecretInput): Promise<WrappedLocalSecretEnvelope> {
    if (handle.provider !== this.provider) {
      throw new Error("Wrapping key handle provider is unsupported.");
    }
    assertNonEmptyString(handle.keyId, "Wrapping key handle id");
    const normalizedContext = normalizeSecretContext(context);
    const response = await this.transport.wrap({
      aadBase64: bytesToBase64(localSecretAdditionalData(normalizedContext)),
      keyId: handle.keyId,
      plaintextBase64: bytesToBase64(plaintext),
    });
    if (
      response.provider !== this.provider ||
      response.algorithm !== AES_GCM_ALGORITHM
    ) {
      throw new Error("Unexpected native keystore wrap response.");
    }
    assertNonEmptyString(response.keyId, "Native keystore wrap key id");
    assertValidAesGcmFields(response.ivBase64, response.ciphertextBase64);

    return {
      algorithm: response.algorithm,
      ciphertext: response.ciphertextBase64,
      context: normalizedContext,
      format: WRAPPED_LOCAL_SECRET_FORMAT,
      iv: response.ivBase64,
      keyId: response.keyId,
      provider: this.provider,
      version: 1,
      wrappedAt: new Date().toISOString(),
    };
  }

  private getOrCreateLegacyKeystore(): WrappingKeyKeystore {
    if (!this.legacyKeystore) {
      throw new Error("Legacy wrapping key keystore is not configured.");
    }
    if (!this.legacyKeystoreInstance) {
      this.legacyKeystoreInstance = this.legacyKeystore.create();
    }
    return this.legacyKeystoreInstance;
  }
}

export function createNativeBridgeWrappingKeyKeystore(
  options: NativeBridgeWrappingKeyKeystoreOptions,
): WrappingKeyKeystore {
  return new NativeBridgeWrappingKeyKeystore(options);
}
