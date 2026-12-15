import { type PropsWithChildren, useContext } from "react";
import { useOptionalEngineHost } from "../engine/EngineProvider";
import { resolveReadyEngineClientForIdentity } from "../engine/resolveReadyEngineClientForIdentity";
import { DatabaseContext, type DatabaseContextValue } from "./databaseContext";

export type { DatabaseContextValue };

const DISABLED_DATABASE_PURGE_ERROR =
  "Cannot purge the local database outside EngineProvider.";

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

/**
 * Provides a fail-closed `DatabaseContext` stub when mounted outside
 * {@link EngineProvider}. Inside `EngineProvider`, `EngineProvider` already
 * exposes the Rust-engine-backed `DatabaseContext`, so this wrapper is a no-op
 * pass-through.
 */
export function DatabaseProvider({ children }: PropsWithChildren) {
  const existing = useContext(DatabaseContext);
  if (existing) {
    return <>{children}</>;
  }
  return (
    <DatabaseContext.Provider value={DISABLED_DATABASE_CONTEXT}>
      {children}
    </DatabaseContext.Provider>
  );
}

export function useDatabase(): DatabaseContextValue {
  const context = useContext(DatabaseContext);
  if (!context) {
    throw new Error("useDatabase must be used within a DatabaseProvider.");
  }

  return context;
}

/**
 * Shared local vault readiness gate across identity/auth hooks: true when the
 * Rust engine bridge is open and schema-migrated (`rustEngineBacked &&
 * status === "ready" && engineClient !== null`), or when a test supplies a
 * mocked legacy `dbClient`.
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
