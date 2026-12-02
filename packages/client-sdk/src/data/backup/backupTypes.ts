import type { BlobByteSource, BlobBytes } from "../blobs/blobContracts";
import type {
  BACKUP_FORMAT_VERSION,
  BACKUP_MANIFEST_FORMAT,
  BackupChunkTypeValue,
} from "./backupConstants";

export type BackupSqlValue = string | number | null;
export type BackupSqlRow = Record<string, BackupSqlValue>;

export interface BackupSummary {
  readonly blobBytes: number;
  readonly blobCount: number;
  readonly missingBlobCount: number;
  readonly rowCount: number;
  readonly tableCount: number;
}

export interface BackupTableSchema {
  readonly columns: ReadonlyArray<string>;
  readonly name: string;
  readonly sql: string;
}

export interface BackupTable extends BackupTableSchema {
  readonly rows: ReadonlyArray<BackupSqlRow>;
}

export interface BackupIndex {
  readonly name: string;
  readonly sql: string;
  readonly tableName: string;
}

export interface BackupSourceMetadata {
  readonly databaseId: string | null;
  readonly signingFingerprint: string | null;
  readonly userAgent: string | null;
}

export interface BackupManifest {
  readonly createdAt: string;
  readonly format: typeof BACKUP_MANIFEST_FORMAT;
  readonly missingBlobStorageKeys: ReadonlyArray<string>;
  readonly source: BackupSourceMetadata;
  readonly summary: BackupSummary;
  readonly version: typeof BACKUP_FORMAT_VERSION;
}

export interface BackupSchemaChunk {
  readonly indexes: ReadonlyArray<BackupIndex>;
  readonly tables: ReadonlyArray<BackupTableSchema>;
}

export interface BackupTableRowsChunk {
  readonly rows: ReadonlyArray<BackupSqlRow>;
  readonly tableName: string;
}

export interface BackupBlobPartHeader {
  readonly byteLength: number;
  readonly partByteLength: number;
  readonly partIndex: number;
  readonly storageKey: string;
  readonly totalParts: number;
}

export interface BackupEndSummary {
  readonly blobBytes: number;
  readonly blobCount: number;
  readonly chunkCount: number;
  readonly missingBlobCount: number;
  readonly rowCount: number;
  readonly tableCount: number;
}

export interface BackupHeader {
  readonly baseIv: BlobBytes;
  readonly encrypted: boolean;
  readonly flags: number;
  readonly kdfIterations: number;
  readonly rawHeaderBytes: BlobBytes;
  readonly salt: BlobBytes;
  readonly version: typeof BACKUP_FORMAT_VERSION;
}

export interface BackupChunkHeader {
  readonly chunkFlags: number;
  readonly chunkIndex: number;
  readonly chunkType: BackupChunkTypeValue;
  readonly compressed: boolean;
  readonly payloadLength: number;
  readonly rawChunkHeaderBytes: BlobBytes;
}

export type BackupProgressPhase =
  | "blobs"
  | "database"
  | "decrypting"
  | "encrypting"
  | "preparing"
  | "restoring";

export interface BackupProgress {
  readonly current: number;
  readonly item?: string | undefined;
  readonly phase: BackupProgressPhase;
  readonly total: number;
}

export type BackupProgressCallback = (progress: BackupProgress) => void;

export interface BackupByteSink {
  write(chunk: BlobBytes): Promise<void> | void;
}

export type BackupByteSource = BlobByteSource;

export interface BackupBlobStreamEntry {
  readonly byteLength: number;
  readonly source: BlobByteSource;
  readonly storageKey: string;
}

export interface BackupBlob {
  readonly byteLength: number;
  readonly bytes: BlobBytes;
  readonly storageKey: string;
}

export interface BackupDatabaseData {
  readonly indexes: ReadonlyArray<BackupIndex>;
  readonly tables: ReadonlyArray<BackupTable>;
}
