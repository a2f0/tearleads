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

export interface BackupReadableFileLike {
  readonly name: string;
  readonly size?: number | undefined;
  arrayBuffer(): Promise<ArrayBuffer>;
  slice?: ((start?: number, end?: number) => Blob) | undefined;
}

/**
 * Wraps a browser `File` (or test double) as a random-access `BackupByteSource`
 * so inspecting the 56-byte header or streaming multi-part blobs never buffers
 * the whole archive in memory.
 */
export function createBackupFileByteSource(
  file: BackupReadableFileLike,
): BackupByteSource {
  if (typeof file.size === "number" && typeof file.slice === "function") {
    const fileSize = file.size;
    const sliceFile = file.slice.bind(file);
    return {
      byteLength: fileSize,
      async read(offset: number, byteLength: number): Promise<BlobBytes> {
        if (
          !Number.isSafeInteger(offset) ||
          !Number.isSafeInteger(byteLength) ||
          offset < 0 ||
          byteLength < 0 ||
          offset + byteLength > fileSize
        ) {
          throw new Error("Backup file read range is out of bounds.");
        }
        if (byteLength === 0) {
          return new Uint8Array(0);
        }
        return new Uint8Array(
          await sliceFile(offset, offset + byteLength).arrayBuffer(),
        );
      },
    };
  }

  let cachedPromise: Promise<BlobBytes> | null = null;
  const loadAll = () => {
    cachedPromise ??= file
      .arrayBuffer()
      .then((buffer) => new Uint8Array(buffer));
    return cachedPromise;
  };
  return {
    byteLength: file.size ?? Number.MAX_SAFE_INTEGER,
    async read(offset: number, byteLength: number): Promise<BlobBytes> {
      const bytes = await loadAll();
      if (
        offset < 0 ||
        byteLength < 0 ||
        offset + byteLength > bytes.byteLength
      ) {
        throw new Error("Backup file read range is out of bounds.");
      }
      const out: BlobBytes = new Uint8Array(byteLength);
      out.set(bytes.subarray(offset, offset + byteLength));
      return out;
    },
  };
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
