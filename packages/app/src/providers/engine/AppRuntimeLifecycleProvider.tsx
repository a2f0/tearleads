import { createContext, type PropsWithChildren, useContext } from "react";
import { useCryptoSession } from "../crypto/CryptoSessionProvider";
import { usePersistentStoragePolicy } from "../db/usePersistentStoragePolicy";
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
  const persistencePolicy = usePersistentStoragePolicy(
    hostConfig.storagePersistence,
    log,
  );

  const value = useAppRuntimeEngineBridge({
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
