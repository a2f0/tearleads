import type { EngineClient } from "@tearleads/client-sdk";
import {
  requestPersistentStorage,
  resolveStoragePersistencePolicy,
} from "@tearleads/client-sdk/sqlite";
import {
  createContext,
  type PropsWithChildren,
  useContext,
  useEffect,
  useMemo,
} from "react";
import { useCryptoSession } from "../crypto/CryptoSessionProvider";
import { useAppHostConfig } from "../host/AppHostConfigProvider";
import { useIdentity } from "../identity/IdentityProvider";
import { useLocalKeyringLock } from "../local-keyring/LocalKeyringLockProvider";
import { useLog } from "../logging/LogProvider";
import { useSystemBootstrap } from "../system-bootstrap/SystemBootstrapProvider";
import { useOptionalEngineHost } from "./EngineProvider";
import {
  type AppEngineRuntimeMode,
  type AppRuntimeLifecycleContextValue,
  useAppRuntimeEngineBridge,
} from "./useAppRuntimeEngineBridge";

export type { AppEngineRuntimeMode, AppRuntimeLifecycleContextValue };

const AppRuntimeLifecycleContext =
  createContext<AppRuntimeLifecycleContextValue | null>(null);

async function bootstrapRustEngineSchema(
  client: EngineClient,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    return;
  }
  const result = await client.dispatch({ method: "migrateSchema" });
  if (result.kind !== "migrated") {
    throw new Error(
      `Unexpected Rust engine migrateSchema response kind: ${result.kind}`,
    );
  }
}

interface AppRuntimeLifecycleProviderProps extends PropsWithChildren {
  readonly engineRuntimeMode?: AppEngineRuntimeMode | undefined;
}

/**
 * Mounts inside `AppRuntimeProvider` below `SystemBootstrapProvider` to drive
 * `EngineProvider` through Rust `AppRuntimeMachine` when opted into
 * `"rust-engine"` mode and surface runtime lifecycle state to telemetry UI.
 */
export function AppRuntimeLifecycleProvider({
  children,
  engineRuntimeMode = "legacy",
}: AppRuntimeLifecycleProviderProps) {
  const hostConfig = useAppHostConfig();
  const localKeyringLock = useLocalKeyringLock();
  const { log, logError } = useLog();
  const engineHost = useOptionalEngineHost();
  const { signingFingerprint } = useIdentity();
  const { sessionRestoreSettled } = useCryptoSession();
  const systemBootstrap = useSystemBootstrap();
  const persistencePolicy = useMemo(
    () => resolveStoragePersistencePolicy(hostConfig.storagePersistence),
    [hostConfig.storagePersistence],
  );

  // Only request persistent storage here in rust-engine mode (when legacy
  // DatabaseProvider is disabled) so legacy mounts never duplicate the request
  // or its log entry.
  useEffect(() => {
    if (engineRuntimeMode !== "rust-engine") {
      return undefined;
    }
    let cancelled = false;
    void requestPersistentStorage(persistencePolicy).then((result) => {
      if (cancelled || result === "not-requested") {
        return;
      }
      log(`Persistent storage request: ${result}`);
    });
    return () => {
      cancelled = true;
    };
  }, [engineRuntimeMode, log, persistencePolicy]);

  const value = useAppRuntimeEngineBridge({
    bootstrapSystem:
      engineRuntimeMode === "rust-engine"
        ? bootstrapRustEngineSchema
        : undefined,
    createLocalKeyring: localKeyringLock.createLocalKeyring,
    engineHost,
    isLocked: localKeyringLock.isLocked,
    localIdentityNamespace: hostConfig.localIdentityNamespace ?? null,
    logError,
    mode: engineRuntimeMode,
    persistence: persistencePolicy.databasePersistence,
    sessionRestoreSettled,
    signingFingerprint,
    systemBootstrapError: systemBootstrap.error,
    systemBootstrapStatus: systemBootstrap.status,
  });

  return (
    <AppRuntimeLifecycleContext.Provider value={value}>
      {children}
    </AppRuntimeLifecycleContext.Provider>
  );
}

/**
 * Returns the active `AppRuntimeMachine` lifecycle state, or `null` outside
 * `AppRuntimeLifecycleProvider`.
 */
export function useOptionalAppRuntimeLifecycle(): AppRuntimeLifecycleContextValue | null {
  return useContext(AppRuntimeLifecycleContext);
}
