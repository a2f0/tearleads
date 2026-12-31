import {
  type BackupByteSource,
  type BackupProgress,
  type BackupSummary,
  type BlobBytes,
  backupFileRequiresPassword,
  type EngineClient,
  type FileSaver,
  type Tearleads,
} from "@tearleads/client-sdk";
import { resolveRootPublicKeys } from "@tearleads/client-sdk/engine-workflows";
import { useCallback } from "react";
import type { AppHostConfig } from "../../host/AppHostConfig";
import {
  type EngineHostContextValue,
  useOptionalEngineHost,
} from "../engine/EngineProvider";
import { resolveCanonicalApiOrigin } from "../engine/sync/useEngineLiveSync";
import { useOptionalAppHostConfig } from "../host/AppHostConfigProvider";
import { useTearleads } from "../sdk/TearleadsProvider";
import { type DatabaseContextValue, useDatabase } from "./DatabaseProvider";
import {
  type EngineStreamingExportToFileResult,
  exportLocalBackupToFileSaver,
} from "./engineBackupExportToFile";
import {
  type EngineStreamingRestoreResult,
  exportLocalBackupViaEngineClient,
  hidesRestoredFolders,
  restoreLocalBackupViaEngineClient,
} from "./engineBackupStreaming";

export type { BackupByteSource, BackupProgress, BackupSummary };
export { backupFileRequiresPassword };

interface LocalBackupOperationInput {
  readonly onProgress?: ((progress: BackupProgress) => void) | undefined;
  readonly password?: string | undefined;
}

interface ExportLocalBackupInput extends LocalBackupOperationInput {}

interface ExportLocalBackupToFileInput extends LocalBackupOperationInput {
  readonly fileSaver: FileSaver;
  readonly mimeType?: string | null | undefined;
}

interface RestoreLocalBackupInput extends LocalBackupOperationInput {
  readonly source: BackupByteSource;
}

interface RestoreLocalBackupResult extends EngineStreamingRestoreResult {
  readonly foldersAreHidden: boolean;
}

interface ExportLocalBackupResult {
  readonly bytes: BlobBytes;
  readonly fileName: string;
  readonly summary: BackupSummary;
}

interface ResolvedBackupRuntime {
  readonly databaseId: string | null;
  readonly engineClient: EngineClient;
  readonly signingFingerprint: string;
  readonly trustDomain: string | undefined;
}

function resolveActiveEngineClient(
  engineHost: EngineHostContextValue | null,
): EngineClient | null {
  const hostSnapshot = engineHost?.getHostSnapshot();
  return hostSnapshot?.engineState.status === "ready"
    ? hostSnapshot.engineState.client
    : null;
}

async function resolveBackupRuntime(input: {
  readonly database: DatabaseContextValue;
  readonly engineHost: EngineHostContextValue | null;
  readonly hostConfig: AppHostConfig | null;
  readonly tearleads: Tearleads;
}): Promise<ResolvedBackupRuntime> {
  const { database, engineHost, hostConfig, tearleads } = input;
  const signingFingerprint = tearleads.identity.signingFingerprint;
  if (!signingFingerprint) {
    throw new Error("Local identity is not ready for backup or restore.");
  }
  await database.ensureIdentityReady(signingFingerprint);
  if (tearleads.identity.signingFingerprint !== signingFingerprint) {
    throw new Error("Local identity changed during backup or restore.");
  }

  const activeEngineClient = resolveActiveEngineClient(engineHost);
  if (!activeEngineClient) {
    throw new Error("Rust engine client is not ready for backup or restore.");
  }
  const trustDomain = hostConfig
    ? (resolveCanonicalApiOrigin(hostConfig.apiBaseUrl) ?? undefined)
    : undefined;
  return {
    databaseId: database.id ?? tearleads.database.id,
    engineClient: activeEngineClient,
    signingFingerprint,
    trustDomain,
  };
}

export function useLocalBackupOperations() {
  const database = useDatabase();
  const engineHost = useOptionalEngineHost();
  const hostConfig = useOptionalAppHostConfig();
  const tearleads = useTearleads();

  const resolveRuntime = useCallback(
    () => resolveBackupRuntime({ database, engineHost, hostConfig, tearleads }),
    [database, engineHost, hostConfig, tearleads],
  );

  const exportLocalBackup = useCallback(
    async ({
      onProgress,
      password,
    }: ExportLocalBackupInput): Promise<ExportLocalBackupResult> => {
      const runtime = await resolveRuntime();
      return exportLocalBackupViaEngineClient(runtime.engineClient, {
        databaseId: runtime.databaseId,
        onProgress,
        password,
        signingFingerprint: runtime.signingFingerprint,
      });
    },
    [resolveRuntime],
  );

  const exportLocalBackupToFile = useCallback(
    async ({
      fileSaver,
      mimeType,
      onProgress,
      password,
    }: ExportLocalBackupToFileInput): Promise<EngineStreamingExportToFileResult> => {
      const runtime = await resolveRuntime();
      return exportLocalBackupToFileSaver(runtime.engineClient, {
        databaseId: runtime.databaseId,
        fileSaver,
        mimeType,
        onCleanupError: (cleanupError) => {
          tearleads.logError(
            "Failed to clean up staged backup export session",
            cleanupError,
          );
        },
        onProgress,
        password,
        signingFingerprint: runtime.signingFingerprint,
      });
    },
    [resolveRuntime, tearleads],
  );

  const restoreLocalBackup = useCallback(
    async ({
      onProgress,
      password,
      source,
    }: RestoreLocalBackupInput): Promise<RestoreLocalBackupResult> => {
      const runtime = await resolveRuntime();
      if (!runtime.trustDomain) {
        throw new Error(
          "Cannot determine canonical trust domain from host apiBaseUrl for Rust engine backup restore.",
        );
      }
      // The Rust engine records `security_incidents` directly inside SQLite
      // using `trustDomain` on purge-checkpoint conflicts; `signingFingerprint`
      // is source metadata rather than a cross-identity rejection gate.
      const { engineClient, trustDomain } = runtime;
      const restored = await restoreLocalBackupViaEngineClient(engineClient, {
        onProgress,
        password,
        source,
        trustDomain,
      });
      // The backup is restored, whether or not the engine can answer this.
      const rootSigningPublicKey =
        resolveRootPublicKeys(tearleads.identity)?.rootSigningPublicKeyBase64 ??
        null;
      const foldersAreHidden = await hidesRestoredFolders(
        engineClient,
        trustDomain,
        rootSigningPublicKey,
      ).catch((error: unknown) => {
        tearleads.logError(
          "Failed to look for the root folder after a restore",
          error,
        );
        return false;
      });
      return { ...restored, foldersAreHidden };
    },
    [resolveRuntime, tearleads],
  );

  return { exportLocalBackup, exportLocalBackupToFile, restoreLocalBackup };
}
