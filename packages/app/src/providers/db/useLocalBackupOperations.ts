import {
  type BackupByteSource,
  type BackupProgress,
  type BackupSummary,
  type BlobBytes,
  backupFileRequiresPassword,
  type EngineClient,
  exportLocalBackupBytes,
  restoreLocalBackupFromSource,
  type Tearleads,
} from "@tearleads/client-sdk";
import { useCallback } from "react";
import type { AppHostConfig } from "../../host/AppHostConfig";
import {
  type EngineHostContextValue,
  useOptionalEngineHost,
} from "../engine/EngineProvider";
import { resolveCanonicalApiOrigin } from "../engine/useEngineLiveSync";
import { useOptionalAppHostConfig } from "../host/AppHostConfigProvider";
import { useTearleads } from "../sdk/TearleadsProvider";
import { useDatabase } from "./DatabaseProvider";
import {
  exportLocalBackupViaEngineClient,
  restoreLocalBackupViaEngineClient,
} from "./engineBackupStreaming";
import type { DatabaseContextValue } from "./useManagedSQLiteRuntime";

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

type ResolvedBackupRuntime =
  | {
      readonly databaseId: string | null;
      readonly engineClient: EngineClient;
      readonly mode: "rust-engine";
      readonly signingFingerprint: string;
      readonly trustDomain: string | undefined;
    }
  | {
      readonly blobStore: Tearleads["blobs"]["store"];
      readonly databaseId: string | null;
      readonly executor: ReturnType<Tearleads["database"]["requireExecSql"]>;
      readonly mode: "legacy";
      readonly signingFingerprint: string;
    };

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

  if (database.rustEngineBacked) {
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
      mode: "rust-engine",
      signingFingerprint,
      trustDomain,
    };
  }

  return {
    blobStore: tearleads.blobs.store,
    databaseId: tearleads.database.id,
    executor: tearleads.database.requireExecSql("Backup / restore"),
    mode: "legacy",
    signingFingerprint,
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
      if (runtime.mode === "rust-engine") {
        return exportLocalBackupViaEngineClient(runtime.engineClient, {
          databaseId: runtime.databaseId,
          onProgress,
          password,
          signingFingerprint: runtime.signingFingerprint,
        });
      }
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
      if (runtime.mode === "rust-engine") {
        if (!runtime.trustDomain) {
          throw new Error(
            "Cannot determine canonical trust domain from host apiBaseUrl for Rust engine backup restore.",
          );
        }
        // The Rust engine records `security_incidents` directly inside SQLite
        // using `trustDomain` on purge-checkpoint conflicts; like the legacy
        // `restoreLocalBackupFromSource` path, `signingFingerprint` is source
        // metadata rather than a cross-identity rejection gate.
        return restoreLocalBackupViaEngineClient(runtime.engineClient, {
          onProgress,
          password,
          source,
          trustDomain: runtime.trustDomain,
        });
      }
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
