import { validateBackupManifest } from "../../data/backup/backupChunkValidation";
import { copyToArrayBufferBytes } from "../../data/backup/backupCrypto";
import {
  BackupRestoreConflictError,
  type BackupSecurityIncidentRecorder,
  purgeCheckpointConflict,
  type SecurityIncidentRecordingStatus,
} from "../../data/backup/backupRestoreConflict";
import { validateBackupSchema } from "../../data/backup/backupSchemaValidation";
import {
  decodeBackupArchive,
  type IndexedBackupBlob,
} from "../../data/backup/backupStreamDecoder";
import type {
  BackupByteSource,
  BackupDatabaseData,
  BackupManifest,
  BackupProgressCallback,
  BackupSummary,
} from "../../data/backup/backupTypes";
import type { DocumentPurgeCheckpointConflictError } from "../../data/backup/terminalSecurityAnchorBackupMerge";
import {
  type BlobBytes,
  type BlobStore,
  createBlobByteSource,
  readBlobByteSource,
} from "../../data/blobs/blobContracts";
import {
  type ExecSql,
  runSerializedSqlMutation,
} from "../../data/sqlite/sqlSchema";
import {
  preflightSecurityAnchorRestore,
  restoreBackupDatabase,
} from "./backupDatabase";

export interface RestoreLocalBackupFromSourceInput {
  readonly blobStore: BlobStore;
  readonly execSql: ExecSql;
  readonly onProgress?: BackupProgressCallback | undefined;
  readonly password?: string | undefined;
  /** Live ledger for the purge pin conflicts the merge uncovers. */
  readonly securityIncidents: BackupSecurityIncidentRecorder;
  readonly source: BackupByteSource;
}

export interface RestoreLocalBackupBytesInput
  extends Omit<RestoreLocalBackupFromSourceInput, "source"> {
  readonly bytes: Uint8Array;
}

export interface RestoreLocalBackupResult {
  readonly manifest: BackupManifest;
  readonly summary: BackupSummary;
}

export interface RestoreBackupDatabasePayloadInput {
  readonly blobStore: BlobStore;
  readonly blobs: ReadonlyArray<IndexedBackupBlob>;
  readonly database: BackupDatabaseData;
  readonly execSql: ExecSql;
  readonly manifest?: BackupManifest | undefined;
  readonly onProgress?: BackupProgressCallback | undefined;
  readonly securityIncidents: BackupSecurityIncidentRecorder;
  readonly summary: BackupSummary;
}

interface BlobRestoreUndo {
  readonly previousBytes: BlobBytes | null;
  readonly storageKey: string;
}

async function rollbackBlobWrites(
  blobStore: BlobStore,
  undo: ReadonlyArray<BlobRestoreUndo>,
): Promise<unknown[]> {
  const errors: unknown[] = [];
  for (const entry of [...undo].reverse()) {
    try {
      if (entry.previousBytes) {
        await blobStore.writeBytes(entry.storageKey, entry.previousBytes);
      } else {
        await blobStore.deleteBytes(entry.storageKey);
      }
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
}

async function writeBackupBlobs(input: {
  readonly blobStore: BlobStore;
  readonly blobs: ReadonlyArray<IndexedBackupBlob>;
  readonly onProgress?: BackupProgressCallback | undefined;
  readonly undo: BlobRestoreUndo[];
}): Promise<void> {
  for (const [index, blob] of input.blobs.entries()) {
    input.onProgress?.({
      current: index + 1,
      item: blob.storageKey,
      phase: "blobs",
      total: input.blobs.length,
    });
    const previousBytes = await input.blobStore.readBytes(blob.storageKey);
    input.undo.push({ previousBytes, storageKey: blob.storageKey });
    const byteSource = blob.openByteSource();
    if (input.blobStore.writeByteSource) {
      await input.blobStore.writeByteSource(blob.storageKey, byteSource);
    } else {
      await input.blobStore.writeBytes(
        blob.storageKey,
        await readBlobByteSource(byteSource),
      );
    }
  }
}

async function recordConflict(
  ledger: BackupSecurityIncidentRecorder,
  conflict: DocumentPurgeCheckpointConflictError,
): Promise<{
  readonly ledgerFailures: ReadonlyArray<unknown>;
  readonly recording: SecurityIncidentRecordingStatus;
}> {
  try {
    const recording = await ledger.record(conflict, conflict.incident);
    return { ledgerFailures: [], recording };
  } catch (ledgerFailure) {
    // A ledger that throws must not displace the refusal it was asked to keep.
    return { ledgerFailures: [ledgerFailure], recording: "failed" };
  }
}

async function restoreValidatedBackup(
  input: RestoreBackupDatabasePayloadInput,
): Promise<BackupSummary> {
  if (input.manifest !== undefined) {
    validateBackupManifest(input.manifest);
  }
  validateBackupSchema(input.database);
  return runSerializedSqlMutation(input.execSql, async (lockedExecSql) => {
    await preflightSecurityAnchorRestore({
      execSql: lockedExecSql,
      restoredTables: input.database.tables,
    });

    const blobUndo: BlobRestoreUndo[] = [];
    try {
      await writeBackupBlobs({
        blobStore: input.blobStore,
        blobs: input.blobs,
        onProgress: input.onProgress,
        undo: blobUndo,
      });
      input.onProgress?.({
        current: 0,
        phase: "restoring",
        total: input.database.tables.length,
      });
      await restoreBackupDatabase({
        execSql: lockedExecSql,
        indexes: input.database.indexes,
        tables: input.database.tables,
      });
      return input.summary;
    } catch (error) {
      const rollbackErrors = await rollbackBlobWrites(
        input.blobStore,
        blobUndo,
      );
      if (rollbackErrors.length > 0) {
        throw new AggregateError(
          [error, ...rollbackErrors],
          `Backup restore failed and ${rollbackErrors.length} blob rollback operation(s) failed`,
        );
      }
      throw error;
    }
  });
}

/** Rejects with `BackupRestoreConflictError` when a purge pin conflict stops the restore. */
export async function restoreBackupDatabasePayload(
  input: RestoreBackupDatabasePayloadInput,
): Promise<BackupSummary> {
  try {
    return await restoreValidatedBackup(input);
  } catch (error) {
    // Recorded after the restore lock is released: the SDK writer takes the
    // same serialized connection, and the failed restore left nothing behind.
    const refusal = purgeCheckpointConflict(error);
    if (!refusal) throw error;
    throw new BackupRestoreConflictError({
      ...refusal,
      ...(await recordConflict(input.securityIncidents, refusal.conflict)),
      cause: error,
    });
  }
}

/**
 * Authenticates and validates the full `.tbu` stream before writing any
 * attachment bytes or modifying SQLite.
 */
export async function restoreLocalBackupFromSource(
  input: RestoreLocalBackupFromSourceInput,
): Promise<RestoreLocalBackupResult> {
  input.onProgress?.({ current: 0, phase: "preparing", total: 1 });
  const archive = await decodeBackupArchive({
    onDecrypt: () =>
      input.onProgress?.({ current: 0, phase: "decrypting", total: 1 }),
    onProgress: input.onProgress,
    password: input.password,
    source: input.source,
  });

  const summary = await restoreBackupDatabasePayload({
    blobStore: input.blobStore,
    blobs: archive.blobs,
    database: archive.database,
    execSql: input.execSql,
    manifest: archive.manifest,
    onProgress: input.onProgress,
    securityIncidents: input.securityIncidents,
    summary: archive.manifest.summary,
  });

  return { manifest: archive.manifest, summary };
}

export async function restoreLocalBackupBytes(
  input: RestoreLocalBackupBytesInput,
): Promise<RestoreLocalBackupResult> {
  return restoreLocalBackupFromSource({
    ...input,
    source: createBlobByteSource(copyToArrayBufferBytes(input.bytes)),
  });
}
