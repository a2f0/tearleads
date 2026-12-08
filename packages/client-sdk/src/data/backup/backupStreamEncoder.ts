import { type BlobBytes, readExactBlobBytes } from "../blobs/blobContracts";
import { compressBackupBytes } from "./backupCompression";
import {
  BACKUP_BLOB_CHUNK_SIZE_BYTES,
  BACKUP_FILE_EXTENSION,
  BACKUP_FORMAT_VERSION,
  BACKUP_GCM_TAG_BYTES,
  BACKUP_IV_BYTES,
  BACKUP_KDF_ITERATIONS,
  BACKUP_MANIFEST_FORMAT,
  BACKUP_SALT_BYTES,
  BACKUP_TARGET_TABLE_ROWS_CHUNK_BYTES,
  BackupChunkType,
  type BackupChunkTypeValue,
  MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES,
} from "./backupConstants";
import {
  type BackupChunkCipher,
  type BackupEncryptionKey,
  deriveBackupKey,
  encryptBackupChunk,
  randomBackupBytes,
} from "./backupCrypto";
import {
  encodeBackupChunkHeader,
  encodeBackupFileHeader,
} from "./backupFileHeader";
import type {
  BackupBlobPartHeader,
  BackupBlobStreamEntry,
  BackupByteSink,
  BackupDatabaseData,
  BackupEndSummary,
  BackupManifest,
  BackupProgressCallback,
  BackupSchemaChunk,
  BackupSourceMetadata,
  BackupSqlRow,
  BackupSummary,
  BackupTable,
  BackupTableRowsChunk,
} from "./backupTypes";

const TEXT_ENCODER = new TextEncoder();

export interface PreparedBackupEncryption {
  readonly baseIv: BlobBytes | null;
  readonly fileHeaderBytes: BlobBytes;
  readonly key: BackupEncryptionKey | null;
}

export interface EncodeBackupToSinkInput {
  readonly blobs: ReadonlyArray<BackupBlobStreamEntry>;
  readonly chunkCipher?: BackupChunkCipher | undefined;
  readonly createdAt?: string | undefined;
  readonly database: BackupDatabaseData;
  readonly kdfIterations?: number | undefined;
  readonly missingBlobStorageKeys: ReadonlyArray<string>;
  readonly onProgress?: BackupProgressCallback | undefined;
  readonly password?: string | undefined;
  readonly preparedEncryption?: PreparedBackupEncryption | undefined;
  readonly sink: BackupByteSink;
  readonly source: BackupSourceMetadata;
}

export interface EncodeBackupResult {
  readonly manifest: BackupManifest;
  readonly summary: BackupSummary;
}

export interface MemoryBackupSink {
  readonly sink: BackupByteSink;
  toBytes(): BlobBytes;
}

export function createMemoryBackupSink(): MemoryBackupSink {
  const chunks: BlobBytes[] = [];
  let totalBytes = 0;

  return {
    sink: {
      write(chunk: BlobBytes): void {
        chunks.push(chunk);
        totalBytes += chunk.byteLength;
      },
    },
    toBytes(): BlobBytes {
      const merged: BlobBytes = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      chunks.length = 0;
      totalBytes = 0;
      return merged;
    },
  };
}

export function createBackupFileName(
  manifest: Pick<BackupManifest, "createdAt" | "source">,
): string {
  const timestamp = manifest.createdAt
    .replaceAll(":", "")
    .replaceAll(".", "")
    .replace("T", "-")
    .replace("Z", "");
  const fingerprintPrefix = manifest.source.signingFingerprint
    ? `${manifest.source.signingFingerprint.slice(0, 12)}-`
    : "";

  return `tearleads-local-backup-${fingerprintPrefix}${timestamp}${BACKUP_FILE_EXTENSION}`;
}

function summarizeBackup(input: {
  readonly blobs: ReadonlyArray<Pick<BackupBlobStreamEntry, "byteLength">>;
  readonly missingBlobStorageKeys: ReadonlyArray<string>;
  readonly tables: ReadonlyArray<BackupTable>;
}): BackupSummary {
  return {
    blobBytes: input.blobs.reduce((total, blob) => total + blob.byteLength, 0),
    blobCount: input.blobs.length,
    missingBlobCount: input.missingBlobStorageKeys.length,
    rowCount: input.tables.reduce(
      (total, table) => total + table.rows.length,
      0,
    ),
    tableCount: input.tables.length,
  };
}

function buildBlobPartPlaintext(
  header: BackupBlobPartHeader,
  partBytes: Uint8Array,
): BlobBytes {
  const headerBytes = TEXT_ENCODER.encode(JSON.stringify(header));
  const payload: BlobBytes = new Uint8Array(
    4 + headerBytes.byteLength + partBytes.byteLength,
  );
  new DataView(payload.buffer).setUint32(0, headerBytes.byteLength, false);
  payload.set(headerBytes, 4);
  payload.set(partBytes, 4 + headerBytes.byteLength);
  return payload;
}

function* batchTableRows(table: BackupTable): Generator<BackupSqlRow[]> {
  if (table.rows.length === 0) return;

  let batch: BackupSqlRow[] = [];
  let estimatedBytes = 64 + table.name.length;

  for (const row of table.rows) {
    const rowBytes = TEXT_ENCODER.encode(JSON.stringify(row)).byteLength + 1;
    if (
      64 + table.name.length + rowBytes >
      MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES
    ) {
      throw new Error(
        `Backup row in table "${table.name}" exceeds the ${MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES}-byte chunk limit.`,
      );
    }
    if (
      batch.length > 0 &&
      estimatedBytes + rowBytes > BACKUP_TARGET_TABLE_ROWS_CHUNK_BYTES
    ) {
      yield batch;
      batch = [];
      estimatedBytes = 64 + table.name.length;
    }
    batch.push(row);
    estimatedBytes += rowBytes;
  }

  if (batch.length > 0) {
    yield batch;
  }
}

interface ChunkWriter {
  readonly chunkCount: () => number;
  writeChunk(input: {
    readonly chunkType: BackupChunkTypeValue;
    readonly compress: boolean;
    readonly plaintext: Uint8Array;
  }): Promise<void>;
  writeJsonChunk(input: {
    readonly chunkType: BackupChunkTypeValue;
    readonly value: unknown;
  }): Promise<void>;
}

function createChunkWriter(input: {
  readonly baseIv: BlobBytes | null;
  readonly fileHeaderBytes: BlobBytes;
  readonly key: BackupEncryptionKey | null;
  readonly sink: BackupByteSink;
}): ChunkWriter {
  let chunkIndex = 0;

  const writeChunk: ChunkWriter["writeChunk"] = async ({
    chunkType,
    compress,
    plaintext,
  }) => {
    if (plaintext.byteLength > MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES) {
      throw new Error(
        `Backup chunk exceeds the ${MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES}-byte limit.`,
      );
    }
    const bodyPlaintext = compress
      ? await compressBackupBytes(plaintext)
      : plaintext;
    const isEncrypted = input.key !== null && input.baseIv !== null;
    const payloadLength =
      bodyPlaintext.byteLength + (isEncrypted ? BACKUP_GCM_TAG_BYTES : 0);
    const chunkHeaderBytes = encodeBackupChunkHeader({
      chunkIndex,
      chunkType,
      compressed: compress,
      payloadLength,
    });
    const payloadBytes: BlobBytes =
      input.key !== null && input.baseIv !== null
        ? await encryptBackupChunk({
            baseIv: input.baseIv,
            chunkHeaderBytes,
            chunkIndex,
            fileHeaderBytes: input.fileHeaderBytes,
            key: input.key,
            plaintext: bodyPlaintext,
          })
        : new Uint8Array(bodyPlaintext);

    await input.sink.write(chunkHeaderBytes);
    await input.sink.write(payloadBytes);
    chunkIndex += 1;
  };

  return {
    chunkCount: () => chunkIndex,
    writeChunk,
    writeJsonChunk: async ({ chunkType, value }) => {
      const plaintext = TEXT_ENCODER.encode(JSON.stringify(value));
      await writeChunk({ chunkType, compress: true, plaintext });
    },
  };
}

export async function prepareBackupEncryption(input: {
  readonly chunkCipher?: BackupChunkCipher | undefined;
  readonly kdfIterations?: number | undefined;
  readonly onProgress?: BackupProgressCallback | undefined;
  readonly password?: string | undefined;
}): Promise<PreparedBackupEncryption> {
  if (input.password === undefined) {
    return {
      baseIv: null,
      fileHeaderBytes: encodeBackupFileHeader({ encrypted: false }),
      key: null,
    };
  }
  if (!input.password) {
    throw new Error("Enter a backup password.");
  }

  const iterations = input.kdfIterations ?? BACKUP_KDF_ITERATIONS;
  const salt = randomBackupBytes(BACKUP_SALT_BYTES);
  const baseIv = randomBackupBytes(BACKUP_IV_BYTES);
  // Validate header fields and iteration bounds before spending PBKDF2 work.
  const fileHeaderBytes = encodeBackupFileHeader({
    baseIv,
    encrypted: true,
    kdfIterations: iterations,
    salt,
  });
  input.onProgress?.({ current: 0, phase: "encrypting", total: 1 });
  const key = await deriveBackupKey({
    chunkCipher: input.chunkCipher,
    iterations,
    password: input.password,
    salt,
  });
  return {
    baseIv,
    fileHeaderBytes,
    key,
  };
}

async function writeDatabaseChunks(
  writer: ChunkWriter,
  database: BackupDatabaseData,
): Promise<void> {
  const schemaChunk: BackupSchemaChunk = {
    indexes: database.indexes,
    tables: database.tables.map(({ columns, name, sql }) => ({
      columns,
      name,
      sql,
    })),
  };
  await writer.writeJsonChunk({
    chunkType: BackupChunkType.SCHEMA,
    value: schemaChunk,
  });

  for (const table of database.tables) {
    for (const rows of batchTableRows(table)) {
      const rowsChunk: BackupTableRowsChunk = { rows, tableName: table.name };
      await writer.writeJsonChunk({
        chunkType: BackupChunkType.TABLE_ROWS,
        value: rowsChunk,
      });
    }
  }
}

async function writeBlobChunks(input: {
  readonly blobs: ReadonlyArray<BackupBlobStreamEntry>;
  readonly onProgress?: BackupProgressCallback | undefined;
  readonly writer: ChunkWriter;
}): Promise<void> {
  for (const [blobIndex, blob] of input.blobs.entries()) {
    input.onProgress?.({
      current: blobIndex + 1,
      item: blob.storageKey,
      phase: "blobs",
      total: input.blobs.length,
    });
    const totalParts = Math.max(
      1,
      Math.ceil(blob.byteLength / BACKUP_BLOB_CHUNK_SIZE_BYTES),
    );
    for (let partIndex = 0; partIndex < totalParts; partIndex += 1) {
      const partOffset = partIndex * BACKUP_BLOB_CHUNK_SIZE_BYTES;
      const partByteLength = Math.min(
        BACKUP_BLOB_CHUNK_SIZE_BYTES,
        blob.byteLength - partOffset,
      );
      const partBytes =
        partByteLength === 0
          ? new Uint8Array(0)
          : await readExactBlobBytes(blob.source, partOffset, partByteLength);
      const partHeader: BackupBlobPartHeader = {
        byteLength: blob.byteLength,
        partByteLength,
        partIndex,
        storageKey: blob.storageKey,
        totalParts,
      };
      await input.writer.writeChunk({
        chunkType: BackupChunkType.BLOB_PART,
        compress: false,
        plaintext: buildBlobPartPlaintext(partHeader, partBytes),
      });
    }
  }
}

export async function encodeBackupToSink(
  input: EncodeBackupToSinkInput,
): Promise<EncodeBackupResult> {
  const summary = summarizeBackup({
    blobs: input.blobs,
    missingBlobStorageKeys: input.missingBlobStorageKeys,
    tables: input.database.tables,
  });
  const manifest: BackupManifest = {
    createdAt: input.createdAt ?? new Date().toISOString(),
    format: BACKUP_MANIFEST_FORMAT,
    missingBlobStorageKeys: [...input.missingBlobStorageKeys],
    source: { ...input.source },
    summary,
    version: BACKUP_FORMAT_VERSION,
  };

  if (input.preparedEncryption && input.chunkCipher) {
    throw new Error(
      "Cannot specify both preparedEncryption and chunkCipher; pass chunkCipher to prepareBackupEncryption instead.",
    );
  }
  let encryption: PreparedBackupEncryption;
  let ownedKey: BackupEncryptionKey | null = null;
  if (input.preparedEncryption) {
    encryption = input.preparedEncryption;
  } else {
    encryption = await prepareBackupEncryption({
      chunkCipher: input.chunkCipher,
      kdfIterations: input.kdfIterations,
      onProgress: input.onProgress,
      password: input.password,
    });
    ownedKey = encryption.key;
  }
  const { baseIv, fileHeaderBytes, key } = encryption;

  try {
    await input.sink.write(fileHeaderBytes);
    const writer = createChunkWriter({
      baseIv,
      fileHeaderBytes,
      key,
      sink: input.sink,
    });

    await writer.writeJsonChunk({
      chunkType: BackupChunkType.MANIFEST,
      value: manifest,
    });
    await writeDatabaseChunks(writer, input.database);
    await writeBlobChunks({
      blobs: input.blobs,
      onProgress: input.onProgress,
      writer,
    });

    const endSummary: BackupEndSummary = {
      ...summary,
      chunkCount: writer.chunkCount() + 1,
    };
    await writer.writeJsonChunk({
      chunkType: BackupChunkType.END,
      value: endSummary,
    });

    return { manifest, summary };
  } finally {
    ownedKey?.wipe();
  }
}
