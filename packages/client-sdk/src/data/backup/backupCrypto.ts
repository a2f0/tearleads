import type { BlobBytes } from "../blobs/blobContracts";
import {
  BACKUP_CHUNK_HEADER_SIZE,
  BACKUP_HEADER_SIZE,
  BACKUP_IV_BYTES,
  BACKUP_KEY_BITS,
} from "./backupConstants";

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
  if (baseIv.byteLength !== BACKUP_IV_BYTES) {
    throw new Error("Backup base IV must be 12 bytes.");
  }
  if (
    !Number.isSafeInteger(chunkIndex) ||
    chunkIndex < 0 ||
    chunkIndex > 0xffff_ffff
  ) {
    throw new Error("Backup chunk index exceeds the AES-GCM nonce space.");
  }
  const iv = copyToArrayBufferBytes(baseIv);
  const view = new DataView(iv.buffer, iv.byteOffset, iv.byteLength);
  view.setUint32(8, (view.getUint32(8, false) ^ chunkIndex) >>> 0, false);
  return iv;
}

export function buildBackupChunkAad(
  fileHeaderBytes: Uint8Array,
  chunkHeaderBytes: Uint8Array,
): BlobBytes {
  if (fileHeaderBytes.byteLength !== BACKUP_HEADER_SIZE) {
    throw new Error("Backup file header length is invalid.");
  }
  if (chunkHeaderBytes.byteLength !== BACKUP_CHUNK_HEADER_SIZE) {
    throw new Error("Backup chunk header length is invalid.");
  }
  const aad: BlobBytes = new Uint8Array(
    BACKUP_HEADER_SIZE + BACKUP_CHUNK_HEADER_SIZE,
  );
  aad.set(fileHeaderBytes, 0);
  aad.set(chunkHeaderBytes, BACKUP_HEADER_SIZE);
  return aad;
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
