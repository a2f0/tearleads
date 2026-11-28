import type {
  BlobBytes,
  BlobStore,
  SecurityIncidents,
} from "@tearleads/client-sdk";
import {
  type ExecSql,
  runSerializedSqlMutation,
} from "@tearleads/client-sdk/sqlite";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  BackupRestoreConflictError,
  purgeCheckpointConflict,
  type SecurityIncidentRecordingStatus,
} from "./backupRestoreConflict";
import { validateBackupSchema } from "./backupSchemaValidation";
import {
  preflightSecurityAnchorRestore,
  quoteSqlIdentifier,
  readBackupDatabase,
  restoreBackupDatabase,
} from "./localBackupDatabase";
import {
  BACKUP_FORMAT_VERSION,
  BACKUP_PAYLOAD_FORMAT,
  type BackupBlob,
  type BackupPayload,
  type BackupSummary,
  type BackupTable,
} from "./localBackupFormat";
import { assertCurrentBackupPayload } from "./localBackupPayload";
import type { DocumentPurgeCheckpointConflictError } from "./terminalSecurityAnchorBackupMerge";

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

type BackupProgressCallback = (progress: BackupProgress) => void;

interface CreateBackupPayloadInput {
  readonly blobStore: BlobStore;
  readonly databaseId: string | null;
  readonly execSql: ExecSql;
  readonly onProgress?: BackupProgressCallback | undefined;
  readonly signingFingerprint: string | null;
}

interface RestoreBackupPayloadInput {
  readonly blobStore: BlobStore;
  readonly execSql: ExecSql;
  readonly onProgress?: BackupProgressCallback | undefined;
  readonly payload: BackupPayload;
  /** Live ledger for the purge pin conflicts the merge uncovers. */
  readonly securityIncidents: Pick<SecurityIncidents, "record">;
}

interface BlobRestoreUndo {
  readonly previousBytes: BlobBytes | null;
  readonly storageKey: string;
}

const ATTACHMENT_BLOB_TABLES = [
  "document_pending_attachments",
  "document_attachment_blob_projection",
] as const;

function asBlobBytes(bytes: Uint8Array): BlobBytes {
  const copy: BlobBytes = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

function readUserAgent(): string | null {
  if (typeof navigator !== "object") {
    return null;
  }

  return navigator.userAgent;
}

async function listReferencedBlobStorageKeys(input: {
  readonly execSql: ExecSql;
  readonly tableNames: ReadonlySet<string>;
}): Promise<string[]> {
  const actualByLower = new Map(
    [...input.tableNames].map((tableName) => [
      tableName.toLowerCase(),
      tableName,
    ]),
  );
  const sourceQueries = ATTACHMENT_BLOB_TABLES.flatMap((tableName) => {
    const actualName = actualByLower.get(tableName);
    return actualName
      ? [
          `SELECT storage_key FROM ${quoteSqlIdentifier(actualName)} WHERE storage_key <> ''`,
        ]
      : [];
  });

  if (sourceQueries.length === 0) {
    return [];
  }

  const rows = await input.execSql(`
    SELECT DISTINCT storage_key
    FROM (${sourceQueries.join(" UNION ALL ")})
    ORDER BY storage_key ASC
  `);

  return rows.flatMap((row) => {
    const { storage_key: storageKey } = row;
    return typeof storageKey === "string" && storageKey ? [storageKey] : [];
  });
}

async function readBackupBlobs(input: {
  readonly blobStore: BlobStore;
  readonly onProgress?: BackupProgressCallback | undefined;
  readonly storageKeys: ReadonlyArray<string>;
}): Promise<{
  readonly blobs: BackupBlob[];
  readonly missingBlobStorageKeys: string[];
}> {
  const blobs: BackupBlob[] = [];
  const missingBlobStorageKeys: string[] = [];

  for (const [index, storageKey] of input.storageKeys.entries()) {
    input.onProgress?.({
      current: index + 1,
      item: storageKey,
      phase: "blobs",
      total: input.storageKeys.length,
    });
    const bytes = await input.blobStore.readBytes(storageKey);
    if (!bytes) {
      missingBlobStorageKeys.push(storageKey);
      continue;
    }

    blobs.push({
      byteLength: bytes.byteLength,
      bytesBase64: bytesToBase64(bytes),
      storageKey,
    });
  }

  return { blobs, missingBlobStorageKeys };
}

function summarizeBackup(input: {
  readonly blobs: ReadonlyArray<BackupBlob>;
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

interface BackupDatabaseSnapshot {
  readonly database: BackupPayload["database"];
  readonly storageKeys: ReadonlyArray<string>;
}

async function readBackupSnapshot({
  execSql,
  onProgress,
}: Pick<
  CreateBackupPayloadInput,
  "execSql" | "onProgress"
>): Promise<BackupDatabaseSnapshot> {
  onProgress?.({ current: 0, phase: "preparing", total: 1 });
  const { indexes, tableNames, tables } = await readBackupDatabase({
    execSql,
    onProgress,
  });

  validateBackupSchema({ indexes, tables });
  const storageKeys = await listReferencedBlobStorageKeys({
    execSql,
    tableNames,
  });
  return { database: { indexes, tables }, storageKeys };
}

export async function createBackupPayload(
  input: CreateBackupPayloadInput,
): Promise<BackupPayload> {
  return runSerializedSqlMutation(input.execSql, async (execSql) => {
    await execSql("BEGIN IMMEDIATE");
    let snapshot: BackupDatabaseSnapshot;
    try {
      // Tables and attachment references come from one snapshot.
      snapshot = await readBackupSnapshot({ ...input, execSql });
      await execSql("COMMIT");
    } catch (error) {
      await execSql("ROLLBACK").catch(() => undefined);
      throw error;
    }

    // The bytes are read after the commit: a transaction left open across
    // blob reads would hold every other tab's statements behind it, and the
    // database worker rolls back a transaction that sends nothing while
    // another tab waits. This tab's sync and purge mutations still wait on the
    // connection lock, so none of them deletes a referenced blob first; a
    // blob gone when it is read is recorded as missing.
    const { blobs, missingBlobStorageKeys } = await readBackupBlobs({
      blobStore: input.blobStore,
      onProgress: input.onProgress,
      storageKeys: snapshot.storageKeys,
    });
    return {
      blobs,
      createdAt: new Date().toISOString(),
      database: snapshot.database,
      format: BACKUP_PAYLOAD_FORMAT,
      missingBlobStorageKeys,
      source: {
        databaseId: input.databaseId,
        signingFingerprint: input.signingFingerprint,
        userAgent: readUserAgent(),
      },
      summary: summarizeBackup({
        blobs,
        missingBlobStorageKeys,
        tables: snapshot.database.tables,
      }),
      version: BACKUP_FORMAT_VERSION,
    };
  });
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
  readonly blobs: ReadonlyArray<BackupBlob>;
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
    await input.blobStore.writeBytes(
      blob.storageKey,
      asBlobBytes(base64ToBytes(blob.bytesBase64)),
    );
  }
}

async function recordConflict(
  ledger: Pick<SecurityIncidents, "record">,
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

/** Rejects with `BackupRestoreConflictError` when a purge pin conflict stops the restore. */
export async function restoreBackupPayload(
  input: RestoreBackupPayloadInput,
): Promise<BackupSummary> {
  try {
    return await restoreValidatedBackupPayload(input);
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

async function restoreValidatedBackupPayload({
  blobStore,
  execSql,
  onProgress,
  payload,
}: RestoreBackupPayloadInput): Promise<BackupSummary> {
  assertCurrentBackupPayload(payload);
  validateBackupSchema(payload.database);
  return runSerializedSqlMutation(execSql, async (lockedExecSql) => {
    await preflightSecurityAnchorRestore({
      execSql: lockedExecSql,
      restoredTables: payload.database.tables,
    });

    const blobUndo: BlobRestoreUndo[] = [];
    try {
      await writeBackupBlobs({
        blobStore,
        blobs: payload.blobs,
        onProgress,
        undo: blobUndo,
      });
      onProgress?.({
        current: 0,
        phase: "restoring",
        total: payload.database.tables.length,
      });
      await restoreBackupDatabase({
        execSql: lockedExecSql,
        indexes: payload.database.indexes,
        tables: payload.database.tables,
      });
      return payload.summary;
    } catch (error) {
      const rollbackErrors = await rollbackBlobWrites(blobStore, blobUndo);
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
