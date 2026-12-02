import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import type {
  BACKUP_FORMAT_VERSION,
  BACKUP_MANIFEST_FORMAT,
} from "../../../src/data/backup/backupConstants";
import type { BackupSecurityIncidentRecorder } from "../../../src/data/backup/backupRestoreConflict";
import { decodeBackupArchive } from "../../../src/data/backup/backupStreamDecoder";
import {
  createMemoryBackupSink,
  encodeBackupToSink,
} from "../../../src/data/backup/backupStreamEncoder";
import type {
  BackupDatabaseData,
  BackupProgressCallback,
  BackupSourceMetadata,
  BackupSummary,
} from "../../../src/data/backup/backupTypes";
import {
  type BlobBytes,
  type BlobStore,
  createBlobByteSource,
  readBlobByteSource,
} from "../../../src/data/blobs/blobContracts";
import type { ExecSql } from "../../../src/data/sqlite/sqlSchema";
import { exportLocalBackupBytes } from "../../../src/workflows/backup/exportBackup";
import { restoreBackupDatabasePayload } from "../../../src/workflows/backup/restoreBackup";

export interface TestBackupBlob {
  readonly byteLength: number;
  readonly bytesBase64: string;
  readonly storageKey: string;
}

export interface TestBackupPayload {
  readonly blobs: ReadonlyArray<TestBackupBlob>;
  readonly createdAt: string;
  readonly database: BackupDatabaseData;
  readonly format: typeof BACKUP_MANIFEST_FORMAT;
  readonly missingBlobStorageKeys: ReadonlyArray<string>;
  readonly source: BackupSourceMetadata;
  readonly summary: BackupSummary;
  readonly version: typeof BACKUP_FORMAT_VERSION;
}

function asBlobBytes(bytes: Uint8Array): BlobBytes {
  const copy: BlobBytes = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

/**
 * Exports through the real `.tbu` binary encoder and decodes through the real
 * `.tbu` decoder so integration tests inspect/mutate payloads over the real
 * format without duplicating production code.
 */
export async function createBackupPayload(input: {
  readonly blobStore: BlobStore;
  readonly databaseId: string | null;
  readonly execSql: ExecSql;
  readonly onProgress?: BackupProgressCallback | undefined;
  readonly signingFingerprint: string | null;
}): Promise<TestBackupPayload> {
  const exported = await exportLocalBackupBytes({
    blobStore: input.blobStore,
    databaseId: input.databaseId,
    execSql: input.execSql,
    onProgress: input.onProgress,
    signingFingerprint: input.signingFingerprint,
  });
  const decoded = await decodeBackupArchive({
    source: createBlobByteSource(exported.bytes),
  });
  const blobs: TestBackupBlob[] = [];
  for (const blob of decoded.blobs) {
    const bytes = await readBlobByteSource(blob.openByteSource());
    blobs.push({
      byteLength: bytes.byteLength,
      bytesBase64: bytesToBase64(bytes),
      storageKey: blob.storageKey,
    });
  }
  return {
    blobs,
    createdAt: decoded.manifest.createdAt,
    database: decoded.database,
    format: decoded.manifest.format,
    missingBlobStorageKeys: decoded.manifest.missingBlobStorageKeys,
    source: decoded.manifest.source,
    summary: decoded.manifest.summary,
    version: decoded.manifest.version,
  };
}

export async function encodeBackupPayload(input: {
  readonly kdfIterations?: number | undefined;
  readonly password?: string | undefined;
  readonly payload: TestBackupPayload;
}): Promise<BlobBytes> {
  const memory = createMemoryBackupSink();
  await encodeBackupToSink({
    blobs: input.payload.blobs.map((blob) => {
      const bytes = asBlobBytes(base64ToBytes(blob.bytesBase64));
      return {
        byteLength: bytes.byteLength,
        source: createBlobByteSource(bytes),
        storageKey: blob.storageKey,
      };
    }),
    createdAt: input.payload.createdAt,
    database: input.payload.database,
    kdfIterations: input.kdfIterations ?? 1_000,
    missingBlobStorageKeys: input.payload.missingBlobStorageKeys,
    password: input.password,
    sink: memory.sink,
    source: input.payload.source,
  });
  return memory.toBytes();
}

export async function decodeBackupPayload(input: {
  readonly bytes: Uint8Array;
  readonly password?: string | undefined;
}): Promise<TestBackupPayload> {
  const decoded = await decodeBackupArchive({
    password: input.password,
    source: createBlobByteSource(asBlobBytes(input.bytes)),
  });
  const blobs: TestBackupBlob[] = [];
  for (const blob of decoded.blobs) {
    const bytes = await readBlobByteSource(blob.openByteSource());
    blobs.push({
      byteLength: bytes.byteLength,
      bytesBase64: bytesToBase64(bytes),
      storageKey: blob.storageKey,
    });
  }
  return {
    blobs,
    createdAt: decoded.manifest.createdAt,
    database: decoded.database,
    format: decoded.manifest.format,
    missingBlobStorageKeys: decoded.manifest.missingBlobStorageKeys,
    source: decoded.manifest.source,
    summary: decoded.manifest.summary,
    version: decoded.manifest.version,
  };
}

export async function restoreBackupPayload(input: {
  readonly blobStore: BlobStore;
  readonly execSql: ExecSql;
  readonly onProgress?: BackupProgressCallback | undefined;
  readonly payload: TestBackupPayload;
  readonly securityIncidents: BackupSecurityIncidentRecorder;
}): Promise<BackupSummary> {
  return restoreBackupDatabasePayload({
    blobStore: input.blobStore,
    blobs: input.payload.blobs.map((blob) => {
      const bytes = asBlobBytes(base64ToBytes(blob.bytesBase64));
      return {
        byteLength: bytes.byteLength,
        openByteSource: () => createBlobByteSource(bytes),
        storageKey: blob.storageKey,
      };
    }),
    database: input.payload.database,
    execSql: input.execSql,
    manifest: {
      createdAt: input.payload.createdAt,
      format: input.payload.format,
      missingBlobStorageKeys: input.payload.missingBlobStorageKeys,
      source: input.payload.source,
      summary: input.payload.summary,
      version: input.payload.version,
    },
    onProgress: input.onProgress,
    securityIncidents: input.securityIncidents,
  });
}
