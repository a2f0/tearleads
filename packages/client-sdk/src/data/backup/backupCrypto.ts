import type { BlobBytes } from "../blobs/blobContracts";
import {
  getRustBackupClient,
  unwrapRustInvalidArgument,
} from "../shared/rustClient";
import { BACKUP_KEY_BITS } from "./backupConstants";

const TEXT_ENCODER = new TextEncoder();

export interface BackupChunkSealInput {
  readonly baseIv: Uint8Array;
  readonly chunkHeaderBytes: Uint8Array;
  readonly chunkIndex: number;
  readonly fileHeaderBytes: Uint8Array;
  readonly key: Uint8Array;
  readonly plaintext: Uint8Array;
}

export interface BackupChunkOpenInput {
  readonly baseIv: Uint8Array;
  readonly chunkHeaderBytes: Uint8Array;
  readonly chunkIndex: number;
  readonly ciphertext: Uint8Array;
  readonly fileHeaderBytes: Uint8Array;
  readonly key: Uint8Array;
}

/**
 * Host-supplied synchronous `.tbu` v19 chunk AEAD cipher (e.g. hardware-
 * accelerated native Rust AES-256-GCM via `@tearleads/core/native`).
 *
 * `input.key` is a live 32-byte buffer that is zeroed on completion or failure;
 * implementations must not retain or copy `input.key` past the synchronous call.
 */
export interface BackupChunkCipher {
  open(input: BackupChunkOpenInput): BlobBytes;
  seal(input: BackupChunkSealInput): BlobBytes;
}

export type BackupEncryptionKey =
  | {
      readonly key: CryptoKey;
      readonly kind: "webcrypto";
      wipe(): void;
    }
  | {
      readonly chunkCipher: BackupChunkCipher;
      isWiped(): boolean;
      readonly key: Uint8Array;
      readonly kind: "cipher";
      wipe(): void;
    };

export function copyToArrayBufferBytes(bytes: Uint8Array): BlobBytes {
  const copy: BlobBytes = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

export function randomBackupBytes(byteLength: number): BlobBytes {
  const bytes: BlobBytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytes;
}

export async function deriveBackupKey(input: {
  readonly chunkCipher?: BackupChunkCipher | undefined;
  readonly iterations: number;
  readonly password: string;
  readonly salt: Uint8Array;
}): Promise<BackupEncryptionKey> {
  const passwordKey = await crypto.subtle.importKey(
    "raw",
    TEXT_ENCODER.encode(input.password),
    "PBKDF2",
    false,
    input.chunkCipher ? ["deriveBits"] : ["deriveKey"],
  );

  const pbkdf2Params = {
    hash: "SHA-256",
    iterations: input.iterations,
    name: "PBKDF2",
    salt: copyToArrayBufferBytes(input.salt),
  };

  if (input.chunkCipher) {
    const bits = await crypto.subtle.deriveBits(
      pbkdf2Params,
      passwordKey,
      BACKUP_KEY_BITS,
    );
    const rawKey = new Uint8Array(bits);
    let wiped = false;
    return {
      chunkCipher: input.chunkCipher,
      isWiped: () => wiped,
      key: rawKey,
      kind: "cipher",
      wipe() {
        wiped = true;
        rawKey.fill(0);
      },
    };
  }

  const key = await crypto.subtle.deriveKey(
    pbkdf2Params,
    passwordKey,
    { length: BACKUP_KEY_BITS, name: "AES-GCM" },
    false,
    ["decrypt", "encrypt"],
  );
  return {
    key,
    kind: "webcrypto",
    wipe() {},
  };
}

function deriveBackupChunkIv(
  baseIv: Uint8Array,
  chunkIndex: number,
): BlobBytes {
  const response = unwrapRustInvalidArgument(() =>
    getRustBackupClient().deriveBackupChunkIv({ baseIv, chunkIndex }),
  );
  return copyToArrayBufferBytes(response.iv);
}

function buildBackupChunkAad(
  fileHeaderBytes: Uint8Array,
  chunkHeaderBytes: Uint8Array,
): BlobBytes {
  const response = unwrapRustInvalidArgument(() =>
    getRustBackupClient().buildBackupChunkAad({
      chunkHeaderBytes,
      fileHeaderBytes,
    }),
  );
  return copyToArrayBufferBytes(response.aad);
}

function isNonAuthChunkCipherError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const kind = Reflect.get(error, "kind");
  // Host/runtime failures propagate intact; `"crypto"` and untyped auth errors
  // map to the standard wrong-password/corrupt-file error like WebCrypto.
  return (
    kind === "unavailable" ||
    kind === "busy" ||
    kind === "panic" ||
    kind === "io"
  );
}

export async function encryptBackupChunk(input: {
  readonly baseIv: Uint8Array;
  readonly chunkHeaderBytes: Uint8Array;
  readonly chunkIndex: number;
  readonly fileHeaderBytes: Uint8Array;
  readonly key: BackupEncryptionKey;
  readonly plaintext: Uint8Array;
}): Promise<BlobBytes> {
  if (input.key.kind === "cipher") {
    if (input.key.isWiped()) {
      throw new Error("Backup encryption key has been wiped.");
    }
    return input.key.chunkCipher.seal({
      baseIv: input.baseIv,
      chunkHeaderBytes: input.chunkHeaderBytes,
      chunkIndex: input.chunkIndex,
      fileHeaderBytes: input.fileHeaderBytes,
      key: input.key.key,
      plaintext: input.plaintext,
    });
  }
  const aad = buildBackupChunkAad(
    input.fileHeaderBytes,
    input.chunkHeaderBytes,
  );
  const iv = deriveBackupChunkIv(input.baseIv, input.chunkIndex);
  const ciphertext = await crypto.subtle.encrypt(
    {
      additionalData: aad,
      iv,
      name: "AES-GCM",
    },
    input.key.key,
    copyToArrayBufferBytes(input.plaintext),
  );
  return new Uint8Array(ciphertext);
}

export async function decryptBackupChunk(input: {
  readonly baseIv: Uint8Array;
  readonly chunkHeaderBytes: Uint8Array;
  readonly chunkIndex: number;
  readonly ciphertext: Uint8Array;
  readonly fileHeaderBytes: Uint8Array;
  readonly key: BackupEncryptionKey;
}): Promise<BlobBytes> {
  if (input.key.kind === "cipher") {
    if (input.key.isWiped()) {
      throw new Error("Backup encryption key has been wiped.");
    }
    try {
      return input.key.chunkCipher.open({
        baseIv: input.baseIv,
        chunkHeaderBytes: input.chunkHeaderBytes,
        chunkIndex: input.chunkIndex,
        ciphertext: input.ciphertext,
        fileHeaderBytes: input.fileHeaderBytes,
        key: input.key.key,
      });
    } catch (error) {
      if (isNonAuthChunkCipherError(error)) {
        throw error;
      }
      throw new Error("Backup password is incorrect or the file is corrupt.", {
        cause: error,
      });
    }
  }
  const aad = buildBackupChunkAad(
    input.fileHeaderBytes,
    input.chunkHeaderBytes,
  );
  const iv = deriveBackupChunkIv(input.baseIv, input.chunkIndex);
  try {
    const plaintext = await crypto.subtle.decrypt(
      {
        additionalData: aad,
        iv,
        name: "AES-GCM",
      },
      input.key.key,
      copyToArrayBufferBytes(input.ciphertext),
    );
    return new Uint8Array(plaintext);
  } catch (error) {
    throw new Error("Backup password is incorrect or the file is corrupt.", {
      cause: error,
    });
  }
}
