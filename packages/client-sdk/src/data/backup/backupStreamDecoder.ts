import type { BlobByteSource } from "../blobs/blobContracts";
import {
  createIndexedBlobByteSource,
  decodeChunkPlaintext,
  decodeJsonChunk,
  type IndexedBlobPart,
  parseBlobPartPlaintext,
  readChunkHeaderAt,
} from "./backupChunkReader";
import {
  validateBackupEndSummary,
  validateBackupManifest,
  validateBackupSchemaChunk,
  validateBackupTableRowsChunk,
} from "./backupChunkValidation";
import {
  BACKUP_CHUNK_HEADER_SIZE,
  BACKUP_HEADER_SIZE,
  BackupChunkType,
} from "./backupConstants";
import {
  type BackupChunkCipher,
  type BackupEncryptionKey,
  deriveBackupKey,
} from "./backupCrypto";
import { readBackupFileHeader } from "./backupFileHeader";
import type {
  BackupByteSource,
  BackupChunkHeader,
  BackupDatabaseData,
  BackupHeader,
  BackupManifest,
  BackupProgressCallback,
  BackupSchemaChunk,
  BackupSqlRow,
  BackupTable,
} from "./backupTypes";

export interface IndexedBackupBlob {
  readonly byteLength: number;
  openByteSource(): BlobByteSource;
  readonly storageKey: string;
}

export interface DecodedBackupArchive {
  readonly blobs: ReadonlyArray<IndexedBackupBlob>;
  /** Wipes derived raw chunk-cipher key material once lazy blob reads finish. */
  close(): void;
  readonly database: BackupDatabaseData;
  readonly header: BackupHeader;
  readonly manifest: BackupManifest;
}

export interface InspectBackupManifestInput {
  readonly chunkCipher?: BackupChunkCipher | undefined;
  readonly onDecrypt?: (() => void) | undefined;
  readonly password?: string | undefined;
  readonly source: BackupByteSource;
}

export interface DecodeBackupArchiveInput extends InspectBackupManifestInput {
  readonly onProgress?: BackupProgressCallback | undefined;
}

interface PendingBlobAssembly {
  readonly byteLength: number;
  nextPartOffset: number;
  readonly parts: IndexedBlobPart[];
  readonly storageKey: string;
  readonly totalParts: number;
}

interface ArchiveDecoderState {
  activeBlob: PendingBlobAssembly | null;
  readonly blobs: IndexedBackupBlob[];
  readonly columnsByTable: ReadonlyMap<string, ReadonlyArray<string>>;
  decodedBlobBytes: number;
  decodedRowCount: number;
  readonly header: BackupHeader;
  readonly key: BackupEncryptionKey | null;
  readonly manifest: BackupManifest;
  phase: "blobs" | "rows";
  readonly rowsByTable: ReadonlyMap<string, BackupSqlRow[]>;
  readonly schema: BackupSchemaChunk;
  readonly seenBlobKeys: Set<string>;
  readonly source: BackupByteSource;
}

async function resolveDecodeKey(input: {
  readonly chunkCipher?: BackupChunkCipher | undefined;
  readonly header: BackupHeader;
  readonly onDecrypt?: (() => void) | undefined;
  readonly password?: string | undefined;
}): Promise<BackupEncryptionKey | null> {
  if (!input.header.encrypted) {
    return null;
  }
  if (!input.password) {
    throw new Error("Enter the restore password.");
  }
  input.onDecrypt?.();
  return deriveBackupKey({
    chunkCipher: input.chunkCipher,
    iterations: input.header.kdfIterations,
    password: input.password,
    salt: input.header.salt,
  });
}

async function readExpectedChunk(input: {
  readonly expectedIndex: number;
  readonly expectedType: number;
  readonly header: BackupHeader;
  readonly key: BackupEncryptionKey | null;
  readonly missingMessage: string;
  readonly offset: number;
  readonly source: BackupByteSource;
}): Promise<{ readonly nextOffset: number; readonly plaintext: Uint8Array }> {
  const chunkHeader = await readChunkHeaderAt(
    input.source,
    input.offset,
    input.expectedIndex,
  );
  if (chunkHeader.chunkType !== input.expectedType) {
    throw new Error(input.missingMessage);
  }
  const payloadFileOffset = input.offset + BACKUP_CHUNK_HEADER_SIZE;
  const plaintext = await decodeChunkPlaintext({
    chunkHeader,
    header: input.header,
    key: input.key,
    payloadFileOffset,
    source: input.source,
  });
  return {
    nextOffset: payloadFileOffset + chunkHeader.payloadLength,
    plaintext,
  };
}

function finalizeActiveBlob(state: ArchiveDecoderState): void {
  const active = state.activeBlob;
  if (!active) return;
  if (
    active.parts.length !== active.totalParts ||
    active.nextPartOffset !== active.byteLength
  ) {
    throw new Error(
      `Backup blob "${active.storageKey}" is incomplete or truncated.`,
    );
  }
  const { byteLength, parts, storageKey } = active;
  state.blobs.push({
    byteLength,
    openByteSource: () =>
      createIndexedBlobByteSource({
        byteLength,
        header: state.header,
        key: state.key,
        parts,
        source: state.source,
      }),
    storageKey,
  });
  state.decodedBlobBytes += byteLength;
  state.activeBlob = null;
}

function applyTableRowsChunk(
  state: ArchiveDecoderState,
  plaintext: Uint8Array,
): void {
  if (state.phase !== "rows") {
    throw new Error(
      "Backup table rows chunk appeared after attachment chunks.",
    );
  }
  const rowsChunk = validateBackupTableRowsChunk(
    decodeJsonChunk(plaintext, "Backup table rows chunk"),
    state.columnsByTable,
  );
  const bucket = state.rowsByTable.get(rowsChunk.tableName);
  if (!bucket) {
    throw new Error(
      `Backup rows chunk references unknown table "${rowsChunk.tableName}".`,
    );
  }
  for (const row of rowsChunk.rows) {
    bucket.push(row);
  }
  state.decodedRowCount += rowsChunk.rows.length;
}

function applyBlobPartChunk(
  state: ArchiveDecoderState,
  chunkHeader: BackupChunkHeader,
  payloadFileOffset: number,
  plaintext: Uint8Array,
): void {
  state.phase = "blobs";
  const parsed = parseBlobPartPlaintext(plaintext);
  const { byteLength, partByteLength, partIndex, storageKey, totalParts } =
    parsed.header;

  if (partIndex === 0) {
    finalizeActiveBlob(state);
    if (state.seenBlobKeys.has(storageKey)) {
      throw new Error(
        `Backup contains duplicate blob entries for "${storageKey}".`,
      );
    }
    state.seenBlobKeys.add(storageKey);
    state.activeBlob = {
      byteLength,
      nextPartOffset: 0,
      parts: [],
      storageKey,
      totalParts,
    };
  }

  const active = state.activeBlob;
  if (
    !active ||
    active.storageKey !== storageKey ||
    active.byteLength !== byteLength ||
    active.totalParts !== totalParts ||
    active.parts.length !== partIndex
  ) {
    throw new Error(
      `Backup blob parts for "${storageKey}" are out of order or mismatched.`,
    );
  }

  active.parts.push({
    chunkHeader,
    dataOffsetInPlaintext: parsed.dataOffsetInPlaintext,
    partByteLength,
    partOffsetInBlob: active.nextPartOffset,
    payloadFileOffset,
  });
  active.nextPartOffset += partByteLength;

  if (active.parts.length === totalParts) {
    finalizeActiveBlob(state);
  }
}

function verifyEndChunk(input: {
  readonly chunkCount: number;
  readonly offset: number;
  readonly plaintext: Uint8Array;
  readonly state: ArchiveDecoderState;
}): void {
  const { state } = input;
  finalizeActiveBlob(state);
  if (input.offset !== state.source.byteLength) {
    throw new Error("Backup file contains unexpected trailing bytes.");
  }
  const end = validateBackupEndSummary(
    decodeJsonChunk(input.plaintext, "Backup end chunk"),
  );
  const { summary } = state.manifest;
  const countsMatch =
    end.chunkCount === input.chunkCount &&
    end.tableCount === state.schema.tables.length &&
    end.rowCount === state.decodedRowCount &&
    end.blobCount === state.blobs.length &&
    end.blobBytes === state.decodedBlobBytes &&
    end.missingBlobCount === state.manifest.missingBlobStorageKeys.length &&
    end.tableCount === summary.tableCount &&
    end.rowCount === summary.rowCount &&
    end.blobCount === summary.blobCount &&
    end.blobBytes === summary.blobBytes &&
    end.missingBlobCount === summary.missingBlobCount;
  if (!countsMatch) {
    throw new Error("Backup summary does not match archived contents.");
  }
}

function buildDecoderState(input: {
  readonly header: BackupHeader;
  readonly key: BackupEncryptionKey | null;
  readonly manifest: BackupManifest;
  readonly schema: BackupSchemaChunk;
  readonly source: BackupByteSource;
}): ArchiveDecoderState {
  const columnsByTable = new Map<string, ReadonlyArray<string>>();
  const rowsByTable = new Map<string, BackupSqlRow[]>();
  for (const table of input.schema.tables) {
    if (columnsByTable.has(table.name)) {
      throw new Error(
        `Backup schema lists table ${table.name} more than once.`,
      );
    }
    columnsByTable.set(table.name, table.columns);
    rowsByTable.set(table.name, []);
  }
  return {
    activeBlob: null,
    blobs: [],
    columnsByTable,
    decodedBlobBytes: 0,
    decodedRowCount: 0,
    header: input.header,
    key: input.key,
    manifest: input.manifest,
    phase: "rows",
    rowsByTable,
    schema: input.schema,
    seenBlobKeys: new Set<string>(),
    source: input.source,
  };
}

export async function inspectBackupManifest(
  input: InspectBackupManifestInput,
): Promise<{
  readonly header: BackupHeader;
  readonly manifest: BackupManifest;
}> {
  const header = await readBackupFileHeader(input.source);
  const key = await resolveDecodeKey({
    chunkCipher: input.chunkCipher,
    header,
    onDecrypt: input.onDecrypt,
    password: input.password,
  });
  try {
    const chunk = await readExpectedChunk({
      expectedIndex: 0,
      expectedType: BackupChunkType.MANIFEST,
      header,
      key,
      missingMessage: "Backup file must begin with a manifest chunk.",
      offset: BACKUP_HEADER_SIZE,
      source: input.source,
    });
    const manifest = validateBackupManifest(
      decodeJsonChunk(chunk.plaintext, "Backup manifest"),
    );
    return { header, manifest };
  } finally {
    key?.wipe();
  }
}

async function decodeArchiveChunks(input: {
  readonly onProgress?: BackupProgressCallback | undefined;
  readonly startOffset: number;
  readonly state: ArchiveDecoderState;
}): Promise<void> {
  const { state } = input;
  const decodePhase = state.header.encrypted ? "decrypting" : "preparing";
  let offset = input.startOffset;
  let chunkIndex = 2;
  let sawEnd = false;

  while (offset < state.source.byteLength) {
    const chunkHeader = await readChunkHeaderAt(
      state.source,
      offset,
      chunkIndex,
    );
    const payloadFileOffset = offset + BACKUP_CHUNK_HEADER_SIZE;
    const plaintext = await decodeChunkPlaintext({
      chunkHeader,
      header: state.header,
      key: state.key,
      payloadFileOffset,
      source: state.source,
    });
    offset = payloadFileOffset + chunkHeader.payloadLength;
    chunkIndex += 1;
    input.onProgress?.({
      current: Math.min(
        100,
        Math.round((offset / state.source.byteLength) * 100),
      ),
      phase: decodePhase,
      total: 100,
    });

    if (chunkHeader.chunkType === BackupChunkType.TABLE_ROWS) {
      applyTableRowsChunk(state, plaintext);
    } else if (chunkHeader.chunkType === BackupChunkType.BLOB_PART) {
      applyBlobPartChunk(state, chunkHeader, payloadFileOffset, plaintext);
    } else if (chunkHeader.chunkType === BackupChunkType.END) {
      verifyEndChunk({ chunkCount: chunkIndex, offset, plaintext, state });
      sawEnd = true;
      break;
    } else {
      throw new Error("Backup file contains an unexpected chunk order.");
    }
  }

  if (!sawEnd) {
    throw new Error("Backup file is truncated (missing end chunk).");
  }
}

export async function decodeBackupArchive(
  input: DecodeBackupArchiveInput,
): Promise<DecodedBackupArchive> {
  const header = await readBackupFileHeader(input.source);
  const key = await resolveDecodeKey({
    chunkCipher: input.chunkCipher,
    header,
    onDecrypt: input.onDecrypt,
    password: input.password,
  });

  try {
    const manifestChunk = await readExpectedChunk({
      expectedIndex: 0,
      expectedType: BackupChunkType.MANIFEST,
      header,
      key,
      missingMessage: "Backup file must begin with a manifest chunk.",
      offset: BACKUP_HEADER_SIZE,
      source: input.source,
    });
    const manifest = validateBackupManifest(
      decodeJsonChunk(manifestChunk.plaintext, "Backup manifest"),
    );

    const schemaChunk = await readExpectedChunk({
      expectedIndex: 1,
      expectedType: BackupChunkType.SCHEMA,
      header,
      key,
      missingMessage: "Backup file is missing its database schema chunk.",
      offset: manifestChunk.nextOffset,
      source: input.source,
    });
    const schema = validateBackupSchemaChunk(
      decodeJsonChunk(schemaChunk.plaintext, "Backup schema chunk"),
    );

    const state = buildDecoderState({
      header,
      key,
      manifest,
      schema,
      source: input.source,
    });
    await decodeArchiveChunks({
      onProgress: input.onProgress,
      startOffset: schemaChunk.nextOffset,
      state,
    });

    const tables: BackupTable[] = schema.tables.map((table) => ({
      columns: table.columns,
      name: table.name,
      rows: state.rowsByTable.get(table.name) ?? [],
      sql: table.sql,
    }));

    return {
      blobs: state.blobs,
      close() {
        key?.wipe();
      },
      database: { indexes: schema.indexes, tables },
      header,
      manifest,
    };
  } catch (error) {
    key?.wipe();
    throw error;
  }
}
