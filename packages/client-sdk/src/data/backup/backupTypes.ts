import type { BlobByteSource, BlobBytes } from "../blobs/blobContracts";
import type { BACKUP_FORMAT_VERSION } from "./backupConstants";

export type BackupSqlValue = string | number | null;
export type BackupSqlRow = Record<string, BackupSqlValue>;

export interface BackupSummary {
  readonly blobBytes: number;
  readonly blobCount: number;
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

export type BackupByteSource = BlobByteSource;
