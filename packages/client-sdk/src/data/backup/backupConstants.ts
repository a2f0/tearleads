/**
 * Binary format constants for Tearleads local backups (.tbu).
 *
 * v19 replaces the single-string JSON `.tlbackup.json` format (v18) with a
 * streamed, chunked binary container (`.tbu`) carrying a fixed 56-byte header,
 * gzip-compressed manifest/schema/table-row chunks, raw 5 MiB attachment blob
 * part chunks, an authenticated end-of-stream commitment chunk, PBKDF2-SHA-256
 * (600,000 iterations), and per-chunk AES-256-GCM authenticated over the file
 * header and chunk header as AAD.
 *
 * Pre-v19 backups are strictly refused without legacy conversion.
 */
export const BACKUP_FORMAT_VERSION = 19;

/** ASCII magic prefix identifying a `.tbu` backup file: "TEARLEADSBAK". */
export const BACKUP_MAGIC_BYTES: Uint8Array<ArrayBuffer> = new Uint8Array([
  0x54, 0x45, 0x41, 0x52, 0x4c, 0x45, 0x41, 0x44, 0x53, 0x42, 0x41, 0x4b,
]);

export const BACKUP_MANIFEST_FORMAT = "tearleads.local-backup.manifest";
export const BACKUP_FILE_EXTENSION = ".tbu";
export const BACKUP_MIME_TYPE = "application/octet-stream";

/** Fixed 56-byte binary header layout. */
export const BACKUP_MAGIC_SIZE = 12;
export const BACKUP_SALT_BYTES = 16;
export const BACKUP_IV_BYTES = 12;
export const BACKUP_HEADER_RESERVED_BYTES = 8;
export const BACKUP_HEADER_SIZE = 56;

/** Fixed 12-byte per-chunk header layout. */
export const BACKUP_CHUNK_HEADER_SIZE = 12;
export const BACKUP_GCM_TAG_BYTES = 16;

/** Header flag bitmask: bit 0 selects AES-256-GCM + PBKDF2-SHA-256 encryption. */
export const BACKUP_FLAG_ENCRYPTED = 0x0001;

/** Chunk flag bitmask: bit 0 indicates gzip-compressed chunk plaintext. */
export const BACKUP_CHUNK_FLAG_COMPRESSED = 0x01;

export const BackupChunkType = {
  MANIFEST: 0,
  SCHEMA: 1,
  TABLE_ROWS: 2,
  BLOB_PART: 3,
  END: 4,
} as const;

export type BackupChunkTypeValue =
  (typeof BackupChunkType)[keyof typeof BackupChunkType];

export const BACKUP_KDF_ITERATIONS = 600_000;
export const BACKUP_KDF_MIN_ITERATIONS = 1_000;
export const BACKUP_KDF_MAX_ITERATIONS = 5_000_000;
export const BACKUP_KEY_BITS = 256;

/** 5 MiB attachment part ceiling, aligned with Tearleads' blob chunk size. */
export const BACKUP_BLOB_CHUNK_SIZE_BYTES = 5 * 1024 * 1024;
/** Target uncompressed JSON size for each `TABLE_ROWS` chunk (4 MiB). */
export const BACKUP_TARGET_TABLE_ROWS_CHUNK_BYTES = 4 * 1024 * 1024;
/** Hard ceiling on any single decompressed chunk to block decompression bombs. */
export const MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES = 32 * 1024 * 1024;
/** Hard ceiling on any single on-disk chunk payload before reading. */
export const MAX_BACKUP_CHUNK_PAYLOAD_BYTES =
  MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES + 1024 * 1024;
