import type { BackupChunkCipher } from "../../data/backup/backupCrypto";
import { validateBackupSchema } from "../../data/backup/backupSchemaValidation";
import {
  createBackupFileName,
  createMemoryBackupSink,
  encodeBackupToSink,
  prepareBackupEncryption,
} from "../../data/backup/backupStreamEncoder";
import type {
  BackupBlobStreamEntry,
  BackupByteSink,
  BackupDatabaseData,
  BackupManifest,
  BackupProgressCallback,
  BackupSummary,
} from "../../data/backup/backupTypes";
import type { BlobBytes, BlobStore } from "../../data/blobs/blobContracts";
import {
  type ExecSql,
  runSerializedSqlMutation,
} from "../../data/sqlite/sqlSchema";
import { quoteSqlIdentifier, readBackupDatabase } from "./backupDatabase";

const ATTACHMENT_BLOB_TABLES = [
  "document_pending_attachments",
  "document_attachment_blob_projection",
] as const;

export interface ExportLocalBackupInput {
  readonly blobStore: BlobStore;
  readonly chunkCipher?: BackupChunkCipher | undefined;
  readonly createdAt?: string | undefined;
  readonly databaseId: string | null;
  readonly execSql: ExecSql;
  readonly includeBlobs?: boolean | undefined;
  readonly kdfIterations?: number | undefined;
  readonly onProgress?: BackupProgressCallback | undefined;
  readonly password?: string | undefined;
  readonly signingFingerprint: string | null;
  readonly userAgent?: string | null | undefined;
}

export interface ExportLocalBackupToSinkInput extends ExportLocalBackupInput {
  readonly sink: BackupByteSink;
}

export interface ExportLocalBackupResult {
  readonly fileName: string;
  readonly manifest: BackupManifest;
  readonly summary: BackupSummary;
}

export interface ExportLocalBackupBytesResult extends ExportLocalBackupResult {
  readonly bytes: BlobBytes;
}

interface BackupDatabaseSnapshot {
  readonly database: BackupDatabaseData;
  readonly storageKeys: ReadonlyArray<string>;
}

function readDefaultUserAgent(): string | null {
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

async function readBackupSnapshot(input: {
  readonly execSql: ExecSql;
  readonly onProgress?: BackupProgressCallback | undefined;
}): Promise<BackupDatabaseSnapshot> {
  input.onProgress?.({ current: 0, phase: "preparing", total: 1 });
  const { indexes, tableNames, tables } = await readBackupDatabase({
    execSql: input.execSql,
    onProgress: input.onProgress,
  });

  validateBackupSchema({ indexes, tables });
  const storageKeys = await listReferencedBlobStorageKeys({
    execSql: input.execSql,
    tableNames,
  });
  return { database: { indexes, tables }, storageKeys };
}

async function openBackupBlobs(input: {
  readonly blobStore: BlobStore;
  readonly includeBlobs: boolean;
  readonly storageKeys: ReadonlyArray<string>;
}): Promise<{
  readonly blobs: BackupBlobStreamEntry[];
  readonly missingBlobStorageKeys: string[];
}> {
  if (!input.includeBlobs) {
    return {
      blobs: [],
      missingBlobStorageKeys: [...input.storageKeys],
    };
  }

  const blobs: BackupBlobStreamEntry[] = [];
  const missingBlobStorageKeys: string[] = [];

  for (const storageKey of input.storageKeys) {
    const byteSource = await input.blobStore.openByteSource(storageKey);

    if (!byteSource) {
      missingBlobStorageKeys.push(storageKey);
      continue;
    }

    blobs.push({
      byteLength: byteSource.byteLength,
      source: byteSource,
      storageKey,
    });
  }

  return { blobs, missingBlobStorageKeys };
}

export async function exportLocalBackupToSink(
  input: ExportLocalBackupToSinkInput,
): Promise<ExportLocalBackupResult> {
  // Derive the PBKDF2 key and validate encryption inputs before acquiring the
  // serialized SQL mutation lock so key stretching does not block SQLite work.
  const preparedEncryption = await prepareBackupEncryption({
    chunkCipher: input.chunkCipher,
    kdfIterations: input.kdfIterations,
    onProgress: input.onProgress,
    password: input.password,
  });

  try {
    return await runSerializedSqlMutation(input.execSql, async (execSql) => {
      await execSql("BEGIN IMMEDIATE");
      let snapshot: BackupDatabaseSnapshot;
      try {
        // Tables and attachment references come from one snapshot.
        snapshot = await readBackupSnapshot({
          execSql,
          onProgress: input.onProgress,
        });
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
      const { blobs, missingBlobStorageKeys } = await openBackupBlobs({
        blobStore: input.blobStore,
        includeBlobs: input.includeBlobs ?? true,
        storageKeys: snapshot.storageKeys,
      });

      const { manifest, summary } = await encodeBackupToSink({
        blobs,
        createdAt: input.createdAt,
        database: snapshot.database,
        missingBlobStorageKeys,
        onProgress: input.onProgress,
        preparedEncryption,
        sink: input.sink,
        source: {
          databaseId: input.databaseId,
          signingFingerprint: input.signingFingerprint,
          userAgent:
            input.userAgent !== undefined
              ? input.userAgent
              : readDefaultUserAgent(),
        },
      });

      return {
        fileName: createBackupFileName(manifest),
        manifest,
        summary,
      };
    });
  } finally {
    preparedEncryption.key?.wipe();
  }
}

export async function exportLocalBackupBytes(
  input: ExportLocalBackupInput,
): Promise<ExportLocalBackupBytesResult> {
  const memory = createMemoryBackupSink();
  const result = await exportLocalBackupToSink({
    ...input,
    sink: memory.sink,
  });
  return {
    ...result,
    bytes: memory.toBytes(),
  };
}
