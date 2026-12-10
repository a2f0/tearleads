import { randomBytes as nodeRandomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  createNativeKeychainBackend,
  type NativeKeychainBackend,
  NativeKeychainError,
  nativeAes256GcmOpen,
  nativeAes256GcmSeal,
} from "@tearleads/core/native";

export const ELECTROBUN_KEYSTORE_PROVIDER = "electrobun-os-keychain";
export const ELECTROBUN_KEYSTORE_ALGORITHM = "aes-256-gcm";
export const ELECTROBUN_KEYSTORE_STATE_FILE = "native-keystore-keys.json";

const KEY_BYTES = 32;
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const MAX_AAD_BYTES = 16 * 1024;
const MAX_PLAINTEXT_BYTES = 64 * 1024;
const SCOPE_HASH_PATTERN = /^[0-9a-f]{64}$/u;
const KEY_ID_PATTERN = /^electrobun-os-keychain:v1:[0-9a-f]{64}$/u;
const CANONICAL_BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

export type NativeKeystoreErrorCode =
  | "invalid"
  | "not-found"
  | "crypto"
  | "unavailable"
  | "locked"
  | "io";

export class NativeKeystoreError extends Error {
  readonly code: NativeKeystoreErrorCode;
  readonly status: number;

  constructor(code: NativeKeystoreErrorCode, message: string, status: number) {
    super(message);
    this.name = "NativeKeystoreError";
    this.code = code;
    this.status = status;
  }
}

export interface NativeKeystoreAead {
  open(input: {
    readonly aad: Uint8Array;
    readonly ciphertext: Uint8Array;
    readonly iv: Uint8Array;
    readonly key: Uint8Array;
  }): Uint8Array<ArrayBuffer>;
  seal(input: {
    readonly aad: Uint8Array;
    readonly iv: Uint8Array;
    readonly key: Uint8Array;
    readonly plaintext: Uint8Array;
  }): Uint8Array<ArrayBuffer>;
}

export interface NativeKeystoreManagerOptions {
  readonly aead?: NativeKeystoreAead | undefined;
  readonly keychain?: NativeKeychainBackend | undefined;
  readonly randomBytes?: ((size: number) => Uint8Array) | undefined;
  readonly service: string;
  readonly stateFilePath: string;
}

export interface NativeKeystoreEnsureResult {
  readonly keyId: string;
  readonly provider: typeof ELECTROBUN_KEYSTORE_PROVIDER;
}

export interface NativeKeystoreWrapInput {
  readonly aadBase64: string;
  readonly keyId: string;
  readonly plaintextBase64: string;
}

export interface NativeKeystoreWrapResult {
  readonly algorithm: typeof ELECTROBUN_KEYSTORE_ALGORITHM;
  readonly ciphertextBase64: string;
  readonly ivBase64: string;
  readonly keyId: string;
  readonly provider: typeof ELECTROBUN_KEYSTORE_PROVIDER;
}

export interface NativeKeystoreUnwrapInput {
  readonly aadBase64: string;
  readonly ciphertextBase64: string;
  readonly ivBase64: string;
  readonly keyId: string;
}

export interface NativeKeystoreUnwrapResult {
  readonly plaintextBase64: string;
}

function decodeCanonicalBase64(
  encoded: string,
  label: string,
  maxBytes: number,
): Uint8Array<ArrayBuffer> {
  if (
    encoded.length > Math.ceil(maxBytes / 3) * 4 + 4 ||
    !CANONICAL_BASE64_PATTERN.test(encoded)
  ) {
    throw new NativeKeystoreError(
      "invalid",
      `${label} must be valid canonical base64.`,
      400,
    );
  }
  const buf = Buffer.from(encoded, "base64");
  if (buf.toString("base64") !== encoded) {
    throw new NativeKeystoreError(
      "invalid",
      `${label} must be valid canonical base64.`,
      400,
    );
  }
  if (buf.byteLength > maxBytes) {
    throw new NativeKeystoreError(
      "invalid",
      `${label} exceeds ${maxBytes} bytes.`,
      400,
    );
  }
  const out = new Uint8Array(buf.byteLength);
  out.set(buf);
  return out;
}

function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
    "base64",
  );
}

function assertScopeHash(scopeHash: string): void {
  if (!SCOPE_HASH_PATTERN.test(scopeHash)) {
    throw new NativeKeystoreError(
      "invalid",
      "scopeHash must be a 64-character lowercase hex digest.",
      400,
    );
  }
}

function assertKeyId(keyId: string): void {
  if (!KEY_ID_PATTERN.test(keyId)) {
    throw new NativeKeystoreError(
      "invalid",
      "Wrapping key id is malformed.",
      400,
    );
  }
}

function keyIdForScopeHash(scopeHash: string): string {
  assertScopeHash(scopeHash);
  return `${ELECTROBUN_KEYSTORE_PROVIDER}:v1:${scopeHash}`;
}

function classifyKeychainError(error: unknown): NativeKeystoreError {
  if (error instanceof NativeKeystoreError) {
    return error;
  }
  if (error instanceof NativeKeychainError) {
    if (error.kind === "locked") {
      return new NativeKeystoreError("locked", error.message, 503);
    }
    if (error.kind === "unavailable") {
      return new NativeKeystoreError("unavailable", error.message, 503);
    }
    if (error.kind === "invalid") {
      return new NativeKeystoreError("invalid", error.message, 400);
    }
    return new NativeKeystoreError("io", error.message, 500);
  }
  return new NativeKeystoreError(
    "io",
    error instanceof Error ? error.message : String(error),
    500,
  );
}

function decodeStoredKey(encoded: string): Uint8Array<ArrayBuffer> {
  const bytes = decodeCanonicalBase64(
    encoded,
    "Stored OS keychain wrapping key",
    KEY_BYTES,
  );
  if (bytes.byteLength !== KEY_BYTES) {
    bytes.fill(0);
    throw new NativeKeystoreError(
      "io",
      "Stored OS keychain wrapping key must be 32 bytes.",
      500,
    );
  }
  return bytes;
}

/**
 * Bun main-process manager for local-keyring wrapping keys stored in the host
 * OS credential store (macOS Keychain, Linux Secret Service, Windows Credential
 * Manager). Raw wrapping key bytes remain strictly inside Bun/Rust and never
 * cross the loopback bridge into the WebView renderer.
 */
export class NativeKeystoreManager {
  private readonly aead: NativeKeystoreAead;
  private readonly keychain: NativeKeychainBackend;
  private readonly randomBytes: (size: number) => Uint8Array;
  private readonly service: string;
  private readonly stateFilePath: string;
  private readonly locksByKeyId = new Map<string, Promise<void>>();
  private stateQueue: Promise<void> = Promise.resolve();
  private knownKeyIds = new Set<string>();
  private stateLoaded = false;

  constructor(options: NativeKeystoreManagerOptions) {
    if (options.service.trim().length === 0) {
      throw new Error("Native keystore service must be non-empty.");
    }
    this.service = options.service;
    this.stateFilePath = options.stateFilePath;
    this.keychain = options.keychain ?? createNativeKeychainBackend();
    this.aead = options.aead ?? {
      open: nativeAes256GcmOpen,
      seal: nativeAes256GcmSeal,
    };
    this.randomBytes =
      options.randomBytes ?? ((size) => new Uint8Array(nodeRandomBytes(size)));
  }

  async ensure(scopeHash: string): Promise<NativeKeystoreEnsureResult> {
    const keyId = keyIdForScopeHash(scopeHash);
    return this.withKeyLock(keyId, async () => {
      let existing: string | null;
      try {
        existing = this.keychain.get(this.service, keyId);
      } catch (error) {
        throw classifyKeychainError(error);
      }
      if (existing !== null) {
        const verified = decodeStoredKey(existing);
        verified.fill(0);
        await this.recordKeyId(keyId);
        return { keyId, provider: ELECTROBUN_KEYSTORE_PROVIDER };
      }

      const rawKey = new Uint8Array(this.randomBytes(KEY_BYTES));
      if (rawKey.byteLength !== KEY_BYTES) {
        rawKey.fill(0);
        throw new NativeKeystoreError(
          "io",
          "CSPRNG failed to generate 32-byte wrapping key.",
          500,
        );
      }
      try {
        const encoded = encodeBase64(rawKey);
        this.keychain.set(this.service, keyId, encoded);
      } catch (error) {
        throw classifyKeychainError(error);
      } finally {
        rawKey.fill(0);
      }
      await this.recordKeyId(keyId);
      return { keyId, provider: ELECTROBUN_KEYSTORE_PROVIDER };
    });
  }

  async wrap(
    input: NativeKeystoreWrapInput,
  ): Promise<NativeKeystoreWrapResult> {
    assertKeyId(input.keyId);
    const aad = decodeCanonicalBase64(input.aadBase64, "aad", MAX_AAD_BYTES);
    const plaintext = decodeCanonicalBase64(
      input.plaintextBase64,
      "plaintext",
      MAX_PLAINTEXT_BYTES,
    );
    let key: Uint8Array<ArrayBuffer> | null = null;
    try {
      key = this.readKeyOrThrow(input.keyId);
      const iv = new Uint8Array(this.randomBytes(IV_BYTES));
      if (iv.byteLength !== IV_BYTES) {
        throw new NativeKeystoreError(
          "io",
          "CSPRNG failed to generate 12-byte IV.",
          500,
        );
      }
      const ciphertext = this.aead.seal({ aad, iv, key, plaintext });
      return {
        algorithm: ELECTROBUN_KEYSTORE_ALGORITHM,
        ciphertextBase64: encodeBase64(ciphertext),
        ivBase64: encodeBase64(iv),
        keyId: input.keyId,
        provider: ELECTROBUN_KEYSTORE_PROVIDER,
      };
    } catch (error) {
      if (error instanceof NativeKeystoreError) {
        throw error;
      }
      throw new NativeKeystoreError(
        "crypto",
        "Wrapped local secret could not be sealed.",
        500,
      );
    } finally {
      key?.fill(0);
      plaintext.fill(0);
    }
  }

  async unwrap(
    input: NativeKeystoreUnwrapInput,
  ): Promise<NativeKeystoreUnwrapResult> {
    assertKeyId(input.keyId);
    const aad = decodeCanonicalBase64(input.aadBase64, "aad", MAX_AAD_BYTES);
    const iv = decodeCanonicalBase64(input.ivBase64, "iv", IV_BYTES);
    if (iv.byteLength !== IV_BYTES) {
      throw new NativeKeystoreError(
        "invalid",
        "Wrapped local secret IV must be 12 bytes.",
        400,
      );
    }
    const ciphertext = decodeCanonicalBase64(
      input.ciphertextBase64,
      "ciphertext",
      MAX_PLAINTEXT_BYTES + GCM_TAG_BYTES,
    );
    if (ciphertext.byteLength < GCM_TAG_BYTES) {
      throw new NativeKeystoreError(
        "invalid",
        "Wrapped local secret ciphertext is truncated.",
        400,
      );
    }
    let key: Uint8Array<ArrayBuffer> | null = null;
    let plaintext: Uint8Array<ArrayBuffer> | null = null;
    try {
      key = this.readKeyOrThrow(input.keyId);
      plaintext = this.aead.open({ aad, ciphertext, iv, key });
      return { plaintextBase64: encodeBase64(plaintext) };
    } catch (error) {
      if (error instanceof NativeKeystoreError) {
        throw error;
      }
      throw new NativeKeystoreError(
        "crypto",
        "Wrapped local secret could not be unwrapped.",
        400,
      );
    } finally {
      key?.fill(0);
      plaintext?.fill(0);
    }
  }

  async delete(scopeHash: string): Promise<void> {
    const keyId = keyIdForScopeHash(scopeHash);
    await this.withKeyLock(keyId, async () => {
      try {
        this.keychain.delete(this.service, keyId);
      } catch (error) {
        throw classifyKeychainError(error);
      }
      await this.forgetKeyId(keyId);
    });
  }

  async wipeAll(): Promise<void> {
    await this.runSerializedState(async () => {
      await this.loadStateLocked();
      for (const keyId of [...this.knownKeyIds]) {
        try {
          this.keychain.delete(this.service, keyId);
        } catch (error) {
          throw classifyKeychainError(error);
        }
        this.knownKeyIds.delete(keyId);
      }
      await rm(this.stateFilePath, { force: true });
    });
  }

  private readKeyOrThrow(keyId: string): Uint8Array<ArrayBuffer> {
    let encoded: string | null;
    try {
      encoded = this.keychain.get(this.service, keyId);
    } catch (error) {
      throw classifyKeychainError(error);
    }
    if (encoded === null) {
      throw new NativeKeystoreError(
        "not-found",
        "Wrapping key is unavailable.",
        404,
      );
    }
    return decodeStoredKey(encoded);
  }

  private async withKeyLock<T>(
    keyId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.locksByKeyId.get(keyId) ?? Promise.resolve();
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const chain = previous.then(() => gate);
    this.locksByKeyId.set(keyId, chain);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locksByKeyId.get(keyId) === chain) {
        this.locksByKeyId.delete(keyId);
      }
    }
  }

  private async runSerializedState(fn: () => Promise<void>): Promise<void> {
    const run = this.stateQueue.then(fn, fn);
    this.stateQueue = run.catch(() => undefined);
    await run;
  }

  private async loadStateLocked(): Promise<void> {
    if (this.stateLoaded) {
      return;
    }
    this.stateLoaded = true;
    try {
      const text = await readFile(this.stateFilePath, "utf8");
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== "object" || parsed === null) {
        return;
      }
      const keyIds = Reflect.get(parsed, "keyIds");
      if (!Array.isArray(keyIds)) {
        return;
      }
      for (const entry of keyIds) {
        if (typeof entry === "string" && KEY_ID_PATTERN.test(entry)) {
          this.knownKeyIds.add(entry);
        }
      }
    } catch {
      // Missing or unreadable marker file starts with an empty set.
    }
  }

  private async persistStateLocked(): Promise<void> {
    await mkdir(dirname(this.stateFilePath), { recursive: true });
    const tempPath = `${this.stateFilePath}.tmp.${process.pid}.${Date.now()}`;
    const payload = JSON.stringify({
      keyIds: [...this.knownKeyIds].sort(),
      version: 1,
    });
    await writeFile(tempPath, payload, { mode: 0o600 });
    await rename(tempPath, this.stateFilePath);
  }

  private async recordKeyId(keyId: string): Promise<void> {
    await this.runSerializedState(async () => {
      await this.loadStateLocked();
      if (this.knownKeyIds.has(keyId)) {
        return;
      }
      this.knownKeyIds.add(keyId);
      await this.persistStateLocked();
    });
  }

  private async forgetKeyId(keyId: string): Promise<void> {
    await this.runSerializedState(async () => {
      await this.loadStateLocked();
      if (!this.knownKeyIds.delete(keyId)) {
        return;
      }
      if (this.knownKeyIds.size === 0) {
        await rm(this.stateFilePath, { force: true });
      } else {
        await this.persistStateLocked();
      }
    });
  }
}
