import {
  type BlobByteSource,
  type BlobBytes,
  readExactBlobBytes,
} from "../blobs/blobContracts";
import { validateBackupBlobPartHeader } from "./backupChunkValidation";
import { decompressBackupBytes } from "./backupCompression";
import {
  BACKUP_CHUNK_HEADER_SIZE,
  BACKUP_GCM_TAG_BYTES,
} from "./backupConstants";
import {
  type BackupEncryptionKey,
  copyToArrayBufferBytes,
  decryptBackupChunk,
} from "./backupCrypto";
import { parseBackupChunkHeader } from "./backupFileHeader";
import { parseBackupJson } from "./backupReaders";
import type {
  BackupByteSource,
  BackupChunkHeader,
  BackupHeader,
} from "./backupTypes";

const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });

export interface IndexedBlobPart {
  readonly chunkHeader: BackupChunkHeader;
  readonly dataOffsetInPlaintext: number;
  readonly partByteLength: number;
  readonly partOffsetInBlob: number;
  readonly payloadFileOffset: number;
}

export async function readChunkHeaderAt(
  source: BackupByteSource,
  offset: number,
  expectedChunkIndex: number,
): Promise<BackupChunkHeader> {
  if (offset + BACKUP_CHUNK_HEADER_SIZE > source.byteLength) {
    throw new Error("Backup file is truncated.");
  }
  const rawHeader = await readExactBlobBytes(
    source,
    offset,
    BACKUP_CHUNK_HEADER_SIZE,
  );
  return parseBackupChunkHeader(rawHeader, expectedChunkIndex);
}

export async function decodeChunkPlaintext(input: {
  readonly chunkHeader: BackupChunkHeader;
  readonly header: BackupHeader;
  readonly key: BackupEncryptionKey | null;
  readonly payloadFileOffset: number;
  readonly source: BackupByteSource;
}): Promise<BlobBytes> {
  const { chunkHeader, header, key, payloadFileOffset, source } = input;
  if (payloadFileOffset + chunkHeader.payloadLength > source.byteLength) {
    throw new Error("Backup file is truncated.");
  }
  if (header.encrypted && chunkHeader.payloadLength < BACKUP_GCM_TAG_BYTES) {
    throw new Error("Backup chunk payload is too short.");
  }

  const rawPayload =
    chunkHeader.payloadLength === 0
      ? new Uint8Array(0)
      : await readExactBlobBytes(
          source,
          payloadFileOffset,
          chunkHeader.payloadLength,
        );

  const decrypted =
    key !== null
      ? await decryptBackupChunk({
          baseIv: header.baseIv,
          chunkHeaderBytes: chunkHeader.rawChunkHeaderBytes,
          chunkIndex: chunkHeader.chunkIndex,
          ciphertext: rawPayload,
          fileHeaderBytes: header.rawHeaderBytes,
          key,
        })
      : rawPayload;

  return chunkHeader.compressed
    ? decompressBackupBytes(decrypted)
    : copyToArrayBufferBytes(decrypted);
}

export function decodeJsonChunk(plaintext: Uint8Array, label: string): unknown {
  let text: string;
  try {
    text = TEXT_DECODER.decode(plaintext);
  } catch (error) {
    throw new Error(`${label} is not valid UTF-8.`, { cause: error });
  }
  return parseBackupJson(text, label);
}

export function parseBlobPartPlaintext(plaintext: Uint8Array): {
  readonly dataOffsetInPlaintext: number;
  readonly header: ReturnType<typeof validateBackupBlobPartHeader>;
} {
  if (plaintext.byteLength < 4) {
    throw new Error("Backup blob part is truncated.");
  }
  const headerLength = new DataView(
    plaintext.buffer,
    plaintext.byteOffset,
    plaintext.byteLength,
  ).getUint32(0, false);
  const dataOffsetInPlaintext = 4 + headerLength;
  if (headerLength === 0 || dataOffsetInPlaintext > plaintext.byteLength) {
    throw new Error("Backup blob part header length is invalid.");
  }
  const parsedHeader = decodeJsonChunk(
    plaintext.subarray(4, dataOffsetInPlaintext),
    "Backup blob part header",
  );
  const actualDataByteLength = plaintext.byteLength - dataOffsetInPlaintext;
  return {
    dataOffsetInPlaintext,
    header: validateBackupBlobPartHeader(parsedHeader, actualDataByteLength),
  };
}

function assertReadRange(
  offset: number,
  byteLength: number,
  totalLength: number,
): void {
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(byteLength) ||
    offset < 0 ||
    byteLength < 0 ||
    offset + byteLength > totalLength
  ) {
    throw new Error("Backup blob read range is out of bounds.");
  }
}

export function createIndexedBlobByteSource(input: {
  readonly byteLength: number;
  readonly header: BackupHeader;
  readonly key: BackupEncryptionKey | null;
  readonly parts: ReadonlyArray<IndexedBlobPart>;
  readonly source: BackupByteSource;
}): BlobByteSource {
  let cachedPartIndex = -1;
  let cachedPartData: BlobBytes | null = null;

  const readPartData = async (partIndex: number): Promise<BlobBytes> => {
    if (cachedPartIndex === partIndex && cachedPartData !== null) {
      return cachedPartData;
    }
    const part = input.parts[partIndex];
    if (!part) {
      throw new Error("Backup blob part index is out of range.");
    }
    const plaintext = await decodeChunkPlaintext({
      chunkHeader: part.chunkHeader,
      header: input.header,
      key: input.key,
      payloadFileOffset: part.payloadFileOffset,
      source: input.source,
    });
    const partData = copyToArrayBufferBytes(
      plaintext.subarray(
        part.dataOffsetInPlaintext,
        part.dataOffsetInPlaintext + part.partByteLength,
      ),
    );
    if (partData.byteLength !== part.partByteLength) {
      throw new Error("Backup blob part was truncated during read.");
    }
    cachedPartIndex = partIndex;
    cachedPartData = partData;
    return partData;
  };

  return {
    byteLength: input.byteLength,
    async read(offset: number, byteLength: number): Promise<BlobBytes> {
      assertReadRange(offset, byteLength, input.byteLength);
      if (byteLength === 0) return new Uint8Array(0);

      const out: BlobBytes = new Uint8Array(byteLength);
      const endOffset = offset + byteLength;
      let outOffset = 0;
      let cursor = offset;
      let remaining = byteLength;

      for (const [partIndex, part] of input.parts.entries()) {
        if (part.partOffsetInBlob + part.partByteLength <= cursor) continue;
        if (part.partOffsetInBlob >= endOffset) break;

        const partData = await readPartData(partIndex);
        const startInPart = cursor - part.partOffsetInBlob;
        const copyLength = Math.min(
          remaining,
          part.partByteLength - startInPart,
        );
        out.set(
          partData.subarray(startInPart, startInPart + copyLength),
          outOffset,
        );
        outOffset += copyLength;
        cursor += copyLength;
        remaining -= copyLength;
        if (remaining === 0) break;
      }

      if (remaining !== 0) {
        throw new Error("Backup blob read did not cover requested bytes.");
      }
      return out;
    },
  };
}
