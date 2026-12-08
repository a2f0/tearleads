import type { BlobBytes } from "../blobs/blobContracts";
import { getRustBackupClient } from "../shared/rustClient";
import { BACKUP_KEY_BITS } from "./backupConstants";
import { runRustBackup } from "./backupTableValidation";

const TEXT_ENCODER = new TextEncoder();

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
  readonly iterations: number;
  readonly password: string;
  readonly salt: Uint8Array;
}): Promise<CryptoKey> {
  const passwordKey = await crypto.subtle.importKey(
    "raw",
    TEXT_ENCODER.encode(input.password),
    "PBKDF2",
    false,
    ["deriveKey"],
  );

  return crypto.subtle.deriveKey(
    {
      hash: "SHA-256",
      iterations: input.iterations,
      name: "PBKDF2",
      salt: copyToArrayBufferBytes(input.salt),
    },
    passwordKey,
    { length: BACKUP_KEY_BITS, name: "AES-GCM" },
    false,
    ["decrypt", "encrypt"],
  );
}

function deriveBackupChunkIv(
  baseIv: Uint8Array,
  chunkIndex: number,
): BlobBytes {
  const response = runRustBackup(() =>
    getRustBackupClient().deriveBackupChunkIv({ baseIv, chunkIndex }),
  );
  return copyToArrayBufferBytes(response.iv);
}

export function buildBackupChunkAad(
  fileHeaderBytes: Uint8Array,
  chunkHeaderBytes: Uint8Array,
): BlobBytes {
  const response = runRustBackup(() =>
    getRustBackupClient().buildBackupChunkAad({
      chunkHeaderBytes,
      fileHeaderBytes,
    }),
  );
  return copyToArrayBufferBytes(response.aad);
}

export async function encryptBackupChunk(input: {
  readonly aad: BlobBytes;
  readonly baseIv: Uint8Array;
  readonly chunkIndex: number;
  readonly key: CryptoKey;
  readonly plaintext: Uint8Array;
}): Promise<BlobBytes> {
  const iv = deriveBackupChunkIv(input.baseIv, input.chunkIndex);
  const ciphertext = await crypto.subtle.encrypt(
    {
      additionalData: input.aad,
      iv,
      name: "AES-GCM",
    },
    input.key,
    copyToArrayBufferBytes(input.plaintext),
  );
  return new Uint8Array(ciphertext);
}

export async function decryptBackupChunk(input: {
  readonly aad: BlobBytes;
  readonly baseIv: Uint8Array;
  readonly chunkIndex: number;
  readonly ciphertext: Uint8Array;
  readonly key: CryptoKey;
}): Promise<BlobBytes> {
  const iv = deriveBackupChunkIv(input.baseIv, input.chunkIndex);
  try {
    const plaintext = await crypto.subtle.decrypt(
      {
        additionalData: input.aad,
        iv,
        name: "AES-GCM",
      },
      input.key,
      copyToArrayBufferBytes(input.ciphertext),
    );
    return new Uint8Array(plaintext);
  } catch (error) {
    throw new Error("Backup password is incorrect or the file is corrupt.", {
      cause: error,
    });
  }
}
