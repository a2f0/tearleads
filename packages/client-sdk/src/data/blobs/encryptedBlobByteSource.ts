import {
  assertReadRange,
  type BlobByteSource,
  type BlobBytes,
  BlobIntegrityError,
  readExactBlobBytes,
} from "./blobContracts";
import {
  AES_GCM_TAG_BYTES,
  asBlobBytes,
  chunkAdditionalData,
  deriveChunkIv,
  ENCRYPTED_BLOB_CHUNK_SIZE,
  type EncryptedBlobEnvelope,
  getChunkPlaintextByteLength,
  type ParsedEncryptedBlobEnvelope,
} from "./encryptedBlobEnvelope";

/**
 * Synchronous AES-256-GCM backend for chunked encrypted blob storage.
 *
 * When `open()` throws an error whose string `kind` property is one of
 * `"unavailable"`, `"busy"`, `"panic"`, or `"io"`, the blob store propagates
 * that host/runtime failure unchanged. All other failures (including
 * `"crypto"`, `"invalid"`, or untyped errors) are wrapped in
 * {@link BlobIntegrityError} to match WebCrypto authentication behavior.
 */
export interface BlobChunkAeadCipher {
  open(input: {
    readonly aad: Uint8Array;
    readonly ciphertext: Uint8Array;
    readonly iv: Uint8Array;
    readonly key: Uint8Array;
  }): Uint8Array;
  seal(input: {
    readonly aad: Uint8Array;
    readonly iv: Uint8Array;
    readonly key: Uint8Array;
    readonly plaintext: Uint8Array;
  }): Uint8Array;
}

export type BlobChunkKeyMaterial =
  | {
      readonly assertOpen: () => void;
      readonly key: CryptoKey;
      readonly kind: "cryptoKey";
    }
  | {
      readonly aead: BlobChunkAeadCipher;
      readonly kind: "aead";
      readonly readKey: () => BlobBytes;
    };

interface BlobEncryptionContext {
  readonly headerBytes: BlobBytes;
  readonly iv: BlobBytes;
  readonly keyMaterial: BlobChunkKeyMaterial;
  readonly namespace: string;
  readonly storageKey: string;
}

interface CreateEncryptedBlobByteSourceInput extends BlobEncryptionContext {
  readonly envelope: EncryptedBlobEnvelope;
  readonly plaintextSource: BlobByteSource;
  readonly prefixBytes: BlobBytes;
}

interface CreateDecryptedBlobByteSourceInput extends BlobEncryptionContext {
  readonly encryptedSource: BlobByteSource;
  readonly parsed: ParsedEncryptedBlobEnvelope;
}

function ciphertextOffset(
  prefixByteLength: number,
  chunkIndex: number,
): number {
  return (
    prefixByteLength +
    chunkIndex * (ENCRYPTED_BLOB_CHUNK_SIZE + AES_GCM_TAG_BYTES)
  );
}

function chunkCiphertextByteLength(
  plaintextByteLength: number,
  chunkIndex: number,
): number {
  return (
    getChunkPlaintextByteLength(plaintextByteLength, chunkIndex) +
    AES_GCM_TAG_BYTES
  );
}

function chunkCipherParams(
  context: BlobEncryptionContext,
  chunkIndex: number,
): { readonly additionalData: BlobBytes; readonly iv: BlobBytes } {
  return {
    iv: deriveChunkIv(context.iv, chunkIndex),
    additionalData: chunkAdditionalData({
      chunkIndex,
      headerBytes: context.headerBytes,
      namespace: context.namespace,
      storageKey: context.storageKey,
    }),
  };
}

function isNonIntegrityAeadError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const kind = Reflect.get(error, "kind");
  // Host/runtime failures propagate intact; `"crypto"` and `"invalid"` (e.g.
  // truncated ciphertext or bad tag) map to BlobIntegrityError like WebCrypto.
  return (
    kind === "unavailable" ||
    kind === "busy" ||
    kind === "panic" ||
    kind === "io"
  );
}

async function encryptChunk(
  input: CreateEncryptedBlobByteSourceInput,
  chunkIndex: number,
): Promise<BlobBytes> {
  const plaintextByteLength = getChunkPlaintextByteLength(
    input.envelope.plaintextByteLength,
    chunkIndex,
  );
  const plaintext = await readExactBlobBytes(
    input.plaintextSource,
    chunkIndex * ENCRYPTED_BLOB_CHUNK_SIZE,
    plaintextByteLength,
  );
  const { additionalData, iv } = chunkCipherParams(input, chunkIndex);
  if (input.keyMaterial.kind === "aead") {
    const key = input.keyMaterial.readKey();
    const sealed = asBlobBytes(
      input.keyMaterial.aead.seal({
        aad: additionalData,
        iv,
        key,
        plaintext,
      }),
    );
    if (sealed.byteLength !== plaintext.byteLength + AES_GCM_TAG_BYTES) {
      throw new Error("Unexpected ciphertext length.");
    }
    return sealed;
  }
  input.keyMaterial.assertOpen();
  return new Uint8Array(
    await crypto.subtle.encrypt(
      { additionalData, iv, name: "AES-GCM" },
      input.keyMaterial.key,
      plaintext,
    ),
  );
}

async function decryptChunk(
  input: CreateDecryptedBlobByteSourceInput,
  chunkIndex: number,
): Promise<BlobBytes> {
  const { envelope, prefixByteLength } = input.parsed;
  const ciphertext = await readExactBlobBytes(
    input.encryptedSource,
    ciphertextOffset(prefixByteLength, chunkIndex),
    chunkCiphertextByteLength(envelope.plaintextByteLength, chunkIndex),
  );
  const { additionalData, iv } = chunkCipherParams(input, chunkIndex);
  const expectedByteLength = getChunkPlaintextByteLength(
    envelope.plaintextByteLength,
    chunkIndex,
  );
  if (input.keyMaterial.kind === "aead") {
    const key = input.keyMaterial.readKey();
    try {
      const plaintext = asBlobBytes(
        input.keyMaterial.aead.open({
          aad: additionalData,
          ciphertext,
          iv,
          key,
        }),
      );
      if (plaintext.byteLength !== expectedByteLength) {
        plaintext.fill(0);
        throw new Error("Unexpected plaintext length.");
      }
      return plaintext;
    } catch (error) {
      if (isNonIntegrityAeadError(error)) {
        throw error;
      }
      throw new BlobIntegrityError(
        "Encrypted blob store payload could not be decrypted.",
      );
    }
  }
  input.keyMaterial.assertOpen();
  try {
    const plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        { additionalData, iv, name: "AES-GCM" },
        input.keyMaterial.key,
        ciphertext,
      ),
    );
    if (plaintext.byteLength !== expectedByteLength) {
      throw new Error("Unexpected plaintext length.");
    }
    return plaintext;
  } catch {
    throw new BlobIntegrityError(
      "Encrypted blob store payload could not be decrypted.",
    );
  }
}

function copyIntersection(input: {
  chunk: BlobBytes;
  chunkOffset: number;
  output: BlobBytes;
  readByteLength: number;
  readOffset: number;
}): void {
  const intersectionStart = Math.max(input.readOffset, input.chunkOffset);
  const intersectionEnd = Math.min(
    input.readOffset + input.readByteLength,
    input.chunkOffset + input.chunk.byteLength,
  );
  if (intersectionStart >= intersectionEnd) {
    return;
  }
  input.output.set(
    input.chunk.subarray(
      intersectionStart - input.chunkOffset,
      intersectionEnd - input.chunkOffset,
    ),
    intersectionStart - input.readOffset,
  );
}

async function readEncryptedRange(
  input: CreateEncryptedBlobByteSourceInput,
  offset: number,
  byteLength: number,
  getEncryptedChunk: (chunkIndex: number) => Promise<BlobBytes>,
): Promise<BlobBytes> {
  const output = new Uint8Array(byteLength);
  copyIntersection({
    chunk: input.prefixBytes,
    chunkOffset: 0,
    output,
    readByteLength: byteLength,
    readOffset: offset,
  });

  const encryptedStart = Math.max(offset, input.prefixBytes.byteLength);
  const encryptedEnd = offset + byteLength;
  if (encryptedStart >= encryptedEnd) {
    return output;
  }
  const relativeStart = encryptedStart - input.prefixBytes.byteLength;
  const firstChunk = Math.floor(
    relativeStart / (ENCRYPTED_BLOB_CHUNK_SIZE + AES_GCM_TAG_BYTES),
  );
  const relativeEnd = encryptedEnd - input.prefixBytes.byteLength;
  const lastChunk = Math.min(
    input.envelope.chunkCount - 1,
    Math.floor(
      Math.max(0, relativeEnd - 1) /
        (ENCRYPTED_BLOB_CHUNK_SIZE + AES_GCM_TAG_BYTES),
    ),
  );

  for (let chunkIndex = firstChunk; chunkIndex <= lastChunk; chunkIndex += 1) {
    const ciphertext = await getEncryptedChunk(chunkIndex);
    copyIntersection({
      chunk: ciphertext,
      chunkOffset: ciphertextOffset(input.prefixBytes.byteLength, chunkIndex),
      output,
      readByteLength: byteLength,
      readOffset: offset,
    });
  }
  return output;
}

async function readDecryptedRange(
  input: CreateDecryptedBlobByteSourceInput,
  offset: number,
  byteLength: number,
): Promise<BlobBytes> {
  const output = new Uint8Array(byteLength);
  if (byteLength === 0) {
    if (input.parsed.envelope.plaintextByteLength === 0) {
      await decryptChunk(input, 0);
    }
    return output;
  }
  const firstChunk = Math.floor(offset / ENCRYPTED_BLOB_CHUNK_SIZE);
  const lastChunk = Math.floor(
    (offset + byteLength - 1) / ENCRYPTED_BLOB_CHUNK_SIZE,
  );
  for (let chunkIndex = firstChunk; chunkIndex <= lastChunk; chunkIndex += 1) {
    const plaintext = await decryptChunk(input, chunkIndex);
    copyIntersection({
      chunk: plaintext,
      chunkOffset: chunkIndex * ENCRYPTED_BLOB_CHUNK_SIZE,
      output,
      readByteLength: byteLength,
      readOffset: offset,
    });
  }
  return output;
}

export function createEncryptedBlobByteSource(
  input: CreateEncryptedBlobByteSourceInput,
): BlobByteSource {
  let cachedChunkIndex = -1;
  let cachedChunkPromise: Promise<BlobBytes> | null = null;

  function getEncryptedChunk(chunkIndex: number): Promise<BlobBytes> {
    if (chunkIndex !== cachedChunkIndex || !cachedChunkPromise) {
      cachedChunkIndex = chunkIndex;
      cachedChunkPromise = encryptChunk(input, chunkIndex);
    }
    return cachedChunkPromise;
  }

  return {
    byteLength:
      input.prefixBytes.byteLength +
      input.envelope.plaintextByteLength +
      input.envelope.chunkCount * AES_GCM_TAG_BYTES,
    async read(offset, byteLength) {
      assertReadRange(this.byteLength, offset, byteLength);
      return readEncryptedRange(input, offset, byteLength, getEncryptedChunk);
    },
  };
}

export function createDecryptedBlobByteSource(
  input: CreateDecryptedBlobByteSourceInput,
): BlobByteSource {
  return {
    byteLength: input.parsed.envelope.plaintextByteLength,
    async read(offset, byteLength) {
      assertReadRange(this.byteLength, offset, byteLength);
      return readDecryptedRange(input, offset, byteLength);
    },
  };
}
