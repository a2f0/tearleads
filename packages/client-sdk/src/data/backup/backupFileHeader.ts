import { type BlobBytes, readExactBlobBytes } from "../blobs/blobContracts";
import {
  BACKUP_CHUNK_FLAG_COMPRESSED,
  BACKUP_CHUNK_HEADER_SIZE,
  BACKUP_FLAG_ENCRYPTED,
  BACKUP_FORMAT_VERSION,
  BACKUP_HEADER_RESERVED_BYTES,
  BACKUP_HEADER_SIZE,
  BACKUP_IV_BYTES,
  BACKUP_KDF_MAX_ITERATIONS,
  BACKUP_KDF_MIN_ITERATIONS,
  BACKUP_MAGIC_BYTES,
  BACKUP_MAGIC_SIZE,
  BACKUP_SALT_BYTES,
  BackupChunkType,
  type BackupChunkTypeValue,
  MAX_BACKUP_CHUNK_PAYLOAD_BYTES,
} from "./backupConstants";
import { copyToArrayBufferBytes } from "./backupCrypto";
import type {
  BackupByteSource,
  BackupChunkHeader,
  BackupHeader,
} from "./backupTypes";

const BACKUP_KNOWN_FLAGS_MASK = BACKUP_FLAG_ENCRYPTED;
const BACKUP_KNOWN_CHUNK_FLAGS_MASK = BACKUP_CHUNK_FLAG_COMPRESSED;

const VERSION_OFFSET = BACKUP_MAGIC_SIZE; // 12
const FLAGS_OFFSET = VERSION_OFFSET + 2; // 14
const ITERATIONS_OFFSET = FLAGS_OFFSET + 2; // 16
const SALT_OFFSET = ITERATIONS_OFFSET + 4; // 20
const BASE_IV_OFFSET = SALT_OFFSET + BACKUP_SALT_BYTES; // 36
const RESERVED_OFFSET = BASE_IV_OFFSET + BACKUP_IV_BYTES; // 48

function isAllZero(bytes: Uint8Array): boolean {
  for (const byte of bytes) {
    if (byte !== 0) return false;
  }
  return true;
}

function isKnownChunkType(value: number): value is BackupChunkTypeValue {
  return (
    value === BackupChunkType.MANIFEST ||
    value === BackupChunkType.SCHEMA ||
    value === BackupChunkType.TABLE_ROWS ||
    value === BackupChunkType.BLOB_PART ||
    value === BackupChunkType.END
  );
}

export function encodeBackupFileHeader(input: {
  readonly baseIv?: Uint8Array | undefined;
  readonly encrypted: boolean;
  readonly kdfIterations?: number | undefined;
  readonly salt?: Uint8Array | undefined;
}): BlobBytes {
  const header: BlobBytes = new Uint8Array(BACKUP_HEADER_SIZE);
  const view = new DataView(header.buffer);
  header.set(BACKUP_MAGIC_BYTES, 0);
  view.setUint16(VERSION_OFFSET, BACKUP_FORMAT_VERSION, false);
  const flags = input.encrypted ? BACKUP_FLAG_ENCRYPTED : 0;
  view.setUint16(FLAGS_OFFSET, flags, false);

  if (input.encrypted) {
    const iterations = input.kdfIterations ?? 0;
    if (
      !Number.isInteger(iterations) ||
      iterations < BACKUP_KDF_MIN_ITERATIONS ||
      iterations > BACKUP_KDF_MAX_ITERATIONS
    ) {
      throw new Error("Backup KDF iterations count is out of safe bounds.");
    }
    if (!input.salt || input.salt.byteLength !== BACKUP_SALT_BYTES) {
      throw new Error("Backup salt must be 16 bytes.");
    }
    if (!input.baseIv || input.baseIv.byteLength !== BACKUP_IV_BYTES) {
      throw new Error("Backup base IV must be 12 bytes.");
    }
    view.setUint32(ITERATIONS_OFFSET, iterations, false);
    header.set(input.salt, SALT_OFFSET);
    header.set(input.baseIv, BASE_IV_OFFSET);
  }
  return header;
}

function parseBackupFileHeader(bytes: Uint8Array): BackupHeader {
  if (bytes.byteLength < BACKUP_HEADER_SIZE) {
    throw new Error("Backup file format is not supported.");
  }
  const rawHeaderBytes = copyToArrayBufferBytes(
    bytes.subarray(0, BACKUP_HEADER_SIZE),
  );
  for (let index = 0; index < BACKUP_MAGIC_SIZE; index += 1) {
    if (rawHeaderBytes[index] !== BACKUP_MAGIC_BYTES[index]) {
      throw new Error("Backup file format is not supported.");
    }
  }

  const view = new DataView(
    rawHeaderBytes.buffer,
    rawHeaderBytes.byteOffset,
    rawHeaderBytes.byteLength,
  );
  const version = view.getUint16(VERSION_OFFSET, false);
  if (version !== BACKUP_FORMAT_VERSION) {
    throw new Error("Backup file version is not supported.");
  }

  const flags = view.getUint16(FLAGS_OFFSET, false);
  if ((flags & ~BACKUP_KNOWN_FLAGS_MASK) !== 0) {
    throw new Error("Backup file flags are not supported.");
  }

  const encrypted = (flags & BACKUP_FLAG_ENCRYPTED) !== 0;
  const kdfIterations = view.getUint32(ITERATIONS_OFFSET, false);
  const salt = copyToArrayBufferBytes(
    rawHeaderBytes.subarray(SALT_OFFSET, SALT_OFFSET + BACKUP_SALT_BYTES),
  );
  const baseIv = copyToArrayBufferBytes(
    rawHeaderBytes.subarray(BASE_IV_OFFSET, BASE_IV_OFFSET + BACKUP_IV_BYTES),
  );
  const reserved = rawHeaderBytes.subarray(
    RESERVED_OFFSET,
    RESERVED_OFFSET + BACKUP_HEADER_RESERVED_BYTES,
  );

  if (!isAllZero(reserved)) {
    throw new Error("Backup file header reserved bytes are invalid.");
  }

  if (encrypted) {
    if (
      kdfIterations < BACKUP_KDF_MIN_ITERATIONS ||
      kdfIterations > BACKUP_KDF_MAX_ITERATIONS
    ) {
      throw new Error("Backup KDF iterations count is out of safe bounds.");
    }
  } else {
    if (kdfIterations !== 0 || !isAllZero(salt) || !isAllZero(baseIv)) {
      throw new Error(
        "Unencrypted backup header contains unexpected key data.",
      );
    }
  }

  return {
    baseIv,
    encrypted,
    flags,
    kdfIterations,
    rawHeaderBytes,
    salt,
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
  if (
    !Number.isSafeInteger(input.payloadLength) ||
    input.payloadLength < 0 ||
    input.payloadLength > MAX_BACKUP_CHUNK_PAYLOAD_BYTES
  ) {
    throw new Error("Backup chunk payload length is out of bounds.");
  }
  if (
    !Number.isSafeInteger(input.chunkIndex) ||
    input.chunkIndex < 0 ||
    input.chunkIndex > 0xffff_ffff
  ) {
    throw new Error("Backup chunk index is out of bounds.");
  }
  const bytes: BlobBytes = new Uint8Array(BACKUP_CHUNK_HEADER_SIZE);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, input.payloadLength, false);
  bytes[4] = input.chunkType;
  bytes[5] = input.compressed ? BACKUP_CHUNK_FLAG_COMPRESSED : 0;
  // bytes[6..7] reserved = 0
  view.setUint32(8, input.chunkIndex, false);
  return bytes;
}

export function parseBackupChunkHeader(
  bytes: Uint8Array,
  expectedChunkIndex: number,
): BackupChunkHeader {
  if (bytes.byteLength !== BACKUP_CHUNK_HEADER_SIZE) {
    throw new Error("Backup chunk header is truncated.");
  }
  const rawChunkHeaderBytes = copyToArrayBufferBytes(bytes);
  const view = new DataView(
    rawChunkHeaderBytes.buffer,
    rawChunkHeaderBytes.byteOffset,
    rawChunkHeaderBytes.byteLength,
  );
  const payloadLength = view.getUint32(0, false);
  if (payloadLength > MAX_BACKUP_CHUNK_PAYLOAD_BYTES) {
    throw new Error("Backup chunk payload length exceeds maximum.");
  }
  const rawType = rawChunkHeaderBytes[4] ?? -1;
  if (!isKnownChunkType(rawType)) {
    throw new Error("Backup chunk type is not supported.");
  }
  const chunkFlags = rawChunkHeaderBytes[5] ?? 0;
  if ((chunkFlags & ~BACKUP_KNOWN_CHUNK_FLAGS_MASK) !== 0) {
    throw new Error("Backup chunk flags are not supported.");
  }
  if (
    (rawChunkHeaderBytes[6] ?? 0) !== 0 ||
    (rawChunkHeaderBytes[7] ?? 0) !== 0
  ) {
    throw new Error("Backup chunk header reserved bytes are invalid.");
  }
  const chunkIndex = view.getUint32(8, false);
  if (chunkIndex !== expectedChunkIndex) {
    throw new Error("Backup chunk sequence is invalid.");
  }

  return {
    chunkFlags,
    chunkIndex,
    chunkType: rawType,
    compressed: (chunkFlags & BACKUP_CHUNK_FLAG_COMPRESSED) !== 0,
    payloadLength,
    rawChunkHeaderBytes,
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
