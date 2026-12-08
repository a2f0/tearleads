import { type BlobBytes, readExactBlobBytes } from "../blobs/blobContracts";
import {
  getRustBackupClient,
  unwrapRustInvalidArgument,
} from "../shared/rustClient";
import {
  BACKUP_FORMAT_VERSION,
  BACKUP_HEADER_SIZE,
  BackupChunkType,
  type BackupChunkTypeValue,
} from "./backupConstants";
import { copyToArrayBufferBytes } from "./backupCrypto";
import type {
  BackupByteSource,
  BackupChunkHeader,
  BackupHeader,
} from "./backupTypes";

function parseChunkTypeValue(value: number): BackupChunkTypeValue {
  switch (value) {
    case BackupChunkType.MANIFEST:
      return BackupChunkType.MANIFEST;
    case BackupChunkType.SCHEMA:
      return BackupChunkType.SCHEMA;
    case BackupChunkType.TABLE_ROWS:
      return BackupChunkType.TABLE_ROWS;
    case BackupChunkType.BLOB_PART:
      return BackupChunkType.BLOB_PART;
    case BackupChunkType.END:
      return BackupChunkType.END;
    default:
      throw new Error("Backup chunk type is not supported.");
  }
}

export function encodeBackupFileHeader(input: {
  readonly baseIv?: Uint8Array | undefined;
  readonly encrypted: boolean;
  readonly kdfIterations?: number | undefined;
  readonly salt?: Uint8Array | undefined;
}): BlobBytes {
  const response = unwrapRustInvalidArgument(() =>
    getRustBackupClient().encodeBackupFileHeader({
      baseIv: input.baseIv ?? new Uint8Array(),
      encrypted: input.encrypted,
      hasKdfIterations: input.kdfIterations !== undefined,
      kdfIterations: input.kdfIterations ?? 0,
      salt: input.salt ?? new Uint8Array(),
    }),
  );
  return copyToArrayBufferBytes(response.headerBytes);
}

function parseBackupFileHeader(bytes: Uint8Array): BackupHeader {
  const response = unwrapRustInvalidArgument(() =>
    getRustBackupClient().parseBackupFileHeader({ bytes }),
  );
  if (response.version !== BACKUP_FORMAT_VERSION) {
    throw new Error("Backup file version is not supported.");
  }
  return {
    baseIv: copyToArrayBufferBytes(response.baseIv),
    encrypted: response.encrypted,
    flags: response.flags,
    kdfIterations: response.kdfIterations,
    rawHeaderBytes: copyToArrayBufferBytes(response.rawHeaderBytes),
    salt: copyToArrayBufferBytes(response.salt),
    version: BACKUP_FORMAT_VERSION,
  };
}

export async function readBackupFileHeader(
  source: BackupByteSource,
): Promise<BackupHeader> {
  if (source.byteLength < BACKUP_HEADER_SIZE) {
    throw new Error("Backup file format is not supported.");
  }
  const prefix = await readExactBlobBytes(source, 0, BACKUP_HEADER_SIZE);
  return parseBackupFileHeader(prefix);
}

export function encodeBackupChunkHeader(input: {
  readonly chunkIndex: number;
  readonly chunkType: BackupChunkTypeValue;
  readonly compressed: boolean;
  readonly payloadLength: number;
}): BlobBytes {
  const response = unwrapRustInvalidArgument(() =>
    getRustBackupClient().encodeBackupChunkHeader({
      chunkIndex: input.chunkIndex,
      chunkType: input.chunkType,
      compressed: input.compressed,
      payloadLength: input.payloadLength,
    }),
  );
  return copyToArrayBufferBytes(response.headerBytes);
}

export function parseBackupChunkHeader(
  bytes: Uint8Array,
  expectedChunkIndex: number,
): BackupChunkHeader {
  const response = unwrapRustInvalidArgument(() =>
    getRustBackupClient().parseBackupChunkHeader({
      bytes,
      expectedChunkIndex,
    }),
  );
  return {
    chunkFlags: response.chunkFlags,
    chunkIndex: response.chunkIndex,
    chunkType: parseChunkTypeValue(response.chunkType),
    compressed: response.compressed,
    payloadLength: response.payloadLength,
    rawChunkHeaderBytes: copyToArrayBufferBytes(response.rawChunkHeaderBytes),
  };
}

export async function backupFileRequiresPassword(
  source: BackupByteSource | Uint8Array,
): Promise<boolean> {
  const header =
    source instanceof Uint8Array
      ? parseBackupFileHeader(source)
      : await readBackupFileHeader(source);
  return header.encrypted;
}
