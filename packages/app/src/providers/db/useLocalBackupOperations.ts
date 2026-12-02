import {
  type BackupByteSource,
  type BackupProgress,
  type BackupSummary,
  type BlobBytes,
  backupFileRequiresPassword,
  exportLocalBackupBytes,
  restoreLocalBackupFromSource,
} from "@tearleads/client-sdk";
import { useCallback } from "react";
import { useTearleads } from "../sdk/TearleadsProvider";
import { useDatabase } from "./DatabaseProvider";

export type { BackupByteSource, BackupProgress, BackupSummary };
export { backupFileRequiresPassword };

interface LocalBackupOperationInput {
  readonly onProgress?: ((progress: BackupProgress) => void) | undefined;
  readonly password?: string | undefined;
}

interface ExportLocalBackupInput extends LocalBackupOperationInput {}

interface RestoreLocalBackupInput extends LocalBackupOperationInput {
  readonly source: BackupByteSource;
}

interface ExportLocalBackupResult {
  readonly bytes: BlobBytes;
  readonly fileName: string;
  readonly summary: BackupSummary;
}

export function useLocalBackupOperations() {
  const database = useDatabase();
  const tearleads = useTearleads();

  const resolveRuntime = useCallback(async () => {
    const signingFingerprint = tearleads.identity.signingFingerprint;
    if (!signingFingerprint || !tearleads.identity.signingKeyPair) {
      throw new Error("Local identity is not ready for backup or restore.");
    }
    await database.ensureIdentityReady(signingFingerprint);
    if (
      tearleads.identity.signingFingerprint !== signingFingerprint ||
      !tearleads.identity.signingKeyPair
    ) {
      throw new Error("Local identity changed during backup or restore.");
    }

    return {
      blobStore: tearleads.blobs.store,
      databaseId: tearleads.database.id,
      executor: tearleads.database.requireExecSql("Backup / restore"),
      signingFingerprint,
    };
  }, [database, tearleads]);

  const exportLocalBackup = useCallback(
    async ({
      onProgress,
      password,
    }: ExportLocalBackupInput): Promise<ExportLocalBackupResult> => {
      const runtime = await resolveRuntime();
      const result = await exportLocalBackupBytes({
        blobStore: runtime.blobStore,
        databaseId: runtime.databaseId,
        execSql: runtime.executor,
        onProgress,
        password,
        signingFingerprint: runtime.signingFingerprint,
      });

      return {
        bytes: result.bytes,
        fileName: result.fileName,
        summary: result.summary,
      };
    },
    [resolveRuntime],
  );

  const restoreLocalBackup = useCallback(
    async ({
      onProgress,
      password,
      source,
    }: RestoreLocalBackupInput): Promise<BackupSummary> => {
      const runtime = await resolveRuntime();
      const result = await restoreLocalBackupFromSource({
        blobStore: runtime.blobStore,
        execSql: runtime.executor,
        onProgress,
        password,
        securityIncidents: tearleads.securityIncidents,
        source,
      });
      return result.summary;
    },
    [resolveRuntime, tearleads],
  );

  return { exportLocalBackup, restoreLocalBackup };
}
