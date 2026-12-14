import { createSQLiteRuntime as createDefaultSQLiteRuntime } from "@tearleads/client-sdk/sqlite";
import {
  createContext,
  type PropsWithChildren,
  useContext,
  useMemo,
} from "react";
import {
  type EngineHostContextValue,
  useOptionalEngineHost,
} from "../engine/EngineProvider";
import { resolveReadyEngineClientForIdentity } from "../engine/engineAuthSessionHelpers";
import { getOrCreateEngineBlobStore } from "../engine/engineThumbnails";
import { useAppHostConfig } from "../host/AppHostConfigProvider";
import { useLocalKeyringLock } from "../local-keyring/LocalKeyringLockProvider";
import { useLog } from "../logging/LogProvider";
import {
  TearleadsRuntimeInfraOverlay,
  useTearleads,
} from "../sdk/TearleadsProvider";
import { useTearleadsStoreSnapshot } from "../sdk/useTearleadsSubscription";
import { useRustEngineDatabaseBridge } from "./rustEngineDatabaseBridge";
import { createSqliteCipherKeyResolver } from "./sqliteCipherKey";
import { sqliteDbNameForSigningFingerprint } from "./sqliteDbName";
import {
  type DatabaseContextValue,
  useManagedSQLiteRuntime,
} from "./useManagedSQLiteRuntime";
import { usePersistentStoragePolicy } from "./usePersistentStoragePolicy";

const DatabaseContext = createContext<DatabaseContextValue | null>(null);

const DISABLED_DATABASE_PURGE_ERROR =
  "Cannot purge the local SQLite database while legacy DatabaseProvider is disabled (rust-engine mode).";

async function rejectDisabledDatabasePurge(): Promise<never> {
  throw new Error(DISABLED_DATABASE_PURGE_ERROR);
}

const DISABLED_DATABASE_CONTEXT: DatabaseContextValue = {
  clearWorker: () => {},
  client: null,
  ensureIdentityReady: async () => undefined,
  id: null,
  purgeIdentityDatabase: rejectDisabledDatabasePurge,
  purgeWorker: rejectDisabledDatabasePurge,
  status: "disabled",
  waitingForAnotherTab: false,
};

function RustEngineDatabaseProvider({
  children,
  engineHost,
}: PropsWithChildren<{ readonly engineHost: EngineHostContextValue }>) {
  const value = useRustEngineDatabaseBridge(engineHost);
  const blobStore = useMemo(
    () =>
      engineHost.client
        ? getOrCreateEngineBlobStore(engineHost.client)
        : undefined,
    [engineHost.client],
  );
  return (
    <DatabaseContext.Provider value={value}>
      <TearleadsRuntimeInfraOverlay
        blobStore={blobStore}
        dbId={value.id}
        dbStatus={value.status === "disabled" ? "idle" : value.status}
      >
        {children}
      </TearleadsRuntimeInfraOverlay>
    </DatabaseContext.Provider>
  );
}

function ManagedDatabaseProvider({ children }: PropsWithChildren) {
  const {
    createSQLiteRuntime = createDefaultSQLiteRuntime,
    releaseDatabaseOnPageHide = true,
    reuseDatabaseWorker = false,
    storagePersistence,
  } = useAppHostConfig();
  const { createLocalKeyring } = useLocalKeyringLock();
  const tearleads = useTearleads();
  const { log, logError } = useLog();
  const identity = useTearleadsStoreSnapshot(tearleads.identity);
  const persistencePolicy = usePersistentStoragePolicy(storagePersistence, log);
  const resolveCipherKey = useMemo(
    () => createSqliteCipherKeyResolver(createLocalKeyring),
    [createLocalKeyring],
  );
  const activeDbName = identity.signingFingerprint
    ? sqliteDbNameForSigningFingerprint(identity.signingFingerprint)
    : null;

  const value = useManagedSQLiteRuntime(
    createSQLiteRuntime,
    activeDbName,
    persistencePolicy,
    resolveCipherKey,
    log,
    logError,
    tearleads,
    reuseDatabaseWorker,
    releaseDatabaseOnPageHide,
  );

  return (
    <DatabaseContext.Provider value={value}>
      {children}
    </DatabaseContext.Provider>
  );
}

/**
 * Owns the legacy SQLite worker database runtime, or bridges `useDatabase()`
 * onto {@link EngineProvider} when mounted with `disabled={true}` (i.e.
 * `engineRuntimeMode === "rust-engine"`). When `disabled` is true outside an
 * `EngineProvider`, falls back to a fail-closed stub.
 *
 * `disabled` is fixed for the lifetime of an `AppRuntimeProvider` mount:
 * toggling it after mount intentionally remounts the subtree so legacy and
 * Rust engine handles are never mixed.
 */
export function DatabaseProvider({
  children,
  disabled = false,
}: PropsWithChildren<{ readonly disabled?: boolean | undefined }>) {
  const engineHost = useOptionalEngineHost();
  if (disabled) {
    if (engineHost) {
      return (
        <RustEngineDatabaseProvider engineHost={engineHost}>
          {children}
        </RustEngineDatabaseProvider>
      );
    }
    return (
      <DatabaseContext.Provider value={DISABLED_DATABASE_CONTEXT}>
        {children}
      </DatabaseContext.Provider>
    );
  }
  return <ManagedDatabaseProvider>{children}</ManagedDatabaseProvider>;
}

export function useDatabase(): DatabaseContextValue {
  const context = useContext(DatabaseContext);
  if (!context) {
    throw new Error("useDatabase must be used within a DatabaseProvider.");
  }

  return context;
}

/**
 * Shared local vault readiness gate across identity/auth hooks: true when
 * either legacy SQLite is open (`dbClient !== null`) or the Rust engine bridge
 * is open and schema-migrated (`rustEngineBacked && status === "ready"`).
 */
export function useVaultReady(expectedSigningFingerprint?: string | null) {
  const {
    client: dbClient,
    rustEngineBacked,
    status: dbStatus,
  } = useDatabase();
  const engineHost = useOptionalEngineHost();
  const engineClient = resolveReadyEngineClientForIdentity(
    engineHost
      ? {
          engineState: engineHost.state,
          lifecycle: engineHost.lifecycleSnapshot,
        }
      : null,
    expectedSigningFingerprint,
  );
  const vaultReady =
    dbClient !== null ||
    (Boolean(rustEngineBacked) &&
      dbStatus === "ready" &&
      engineClient !== null);
  return { engineClient, vaultReady };
}
