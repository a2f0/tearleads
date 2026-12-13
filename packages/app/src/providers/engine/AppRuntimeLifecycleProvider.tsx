import type { EngineClient } from "@tearleads/client-sdk";
import {
  createSQLiteRuntime as createDefaultSQLiteRuntime,
  requestPersistentStorage,
  resolveStoragePersistencePolicy,
  type StoragePersistencePolicy,
} from "@tearleads/client-sdk/sqlite";
import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { useCryptoSession } from "../crypto/CryptoSessionProvider";
import { createSqliteCipherKeyResolver } from "../db/sqliteCipherKey";
import { sqliteDbNameForSigningFingerprint } from "../db/sqliteDbName";
import { useOptionalAppSyncMode } from "../host/AppCapabilitiesProvider";
import { useAppHostConfig } from "../host/AppHostConfigProvider";
import { useIdentity } from "../identity/IdentityProvider";
import { useLocalKeyringLock } from "../local-keyring/LocalKeyringLockProvider";
import { useLog } from "../logging/LogProvider";
import { useOptionalTearleadsRuntime } from "../sdk/TearleadsProvider";
import { useSystemBootstrap } from "../system-bootstrap/SystemBootstrapProvider";
import {
  type EngineHostContextValue,
  useOptionalEngineHost,
} from "./EngineProvider";
import {
  type AppEngineRuntimeMode,
  type AppRuntimeLifecycleContextValue,
  useAppRuntimeEngineBridge,
} from "./useAppRuntimeEngineBridge";
import { useEngineLiveSync } from "./useEngineLiveSync";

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

function useRustEnginePersistentStorageRequest(
  engineRuntimeMode: AppEngineRuntimeMode,
  persistencePolicy: StoragePersistencePolicy,
  log: (message: string) => void,
): void {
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
}

interface EngineLifecyclePublisherInput {
  readonly activeDbName: string | null;
  readonly activeSigningFingerprint: string | null;
  readonly engineRuntimeMode: AppEngineRuntimeMode;
  readonly publishLifecycle:
    | EngineHostContextValue["publishLifecycle"]
    | undefined;
  readonly resolveSqliteKey: (() => Promise<string | undefined>) | null;
}

interface LifecyclePublisherRefs {
  activeDbName: string | null;
  activeSigningFingerprint: string | null;
  engineRuntimeMode: AppEngineRuntimeMode;
  publishLifecycle: EngineHostContextValue["publishLifecycle"] | undefined;
  resolveSqliteKey: (() => Promise<string | undefined>) | null;
  retry: () => void;
}

function useEngineLifecyclePublisher(input: EngineLifecyclePublisherInput) {
  const {
    activeDbName,
    activeSigningFingerprint,
    engineRuntimeMode,
    publishLifecycle,
    resolveSqliteKey,
  } = input;
  const refs = useRef<LifecyclePublisherRefs>({
    activeDbName,
    activeSigningFingerprint,
    engineRuntimeMode,
    publishLifecycle,
    resolveSqliteKey,
    retry: () => undefined,
  });
  refs.current.activeDbName = activeDbName;
  refs.current.activeSigningFingerprint = activeSigningFingerprint;
  refs.current.engineRuntimeMode = engineRuntimeMode;
  refs.current.publishLifecycle = publishLifecycle;
  refs.current.resolveSqliteKey = resolveSqliteKey;

  const onStateChange = useCallback(
    (nextState: AppRuntimeLifecycleContextValue["state"]) => {
      const cur = refs.current;
      if (!cur.publishLifecycle || cur.engineRuntimeMode !== "rust-engine") {
        return;
      }
      cur.publishLifecycle(
        {
          activeDbName: cur.activeDbName,
          activeSigningFingerprint: cur.activeSigningFingerprint,
          hasLifecycleOwner: true,
          runtimeState: nextState,
        },
        { resolveSqliteKey: cur.resolveSqliteKey, retry: cur.retry },
      );
    },
    [],
  );

  return { onStateChange, refs };
}

function useCommitEngineLifecycleSnapshot(
  input: EngineLifecyclePublisherInput & {
    readonly refs: { current: LifecyclePublisherRefs };
    readonly value: AppRuntimeLifecycleContextValue;
  },
): void {
  const {
    activeDbName,
    activeSigningFingerprint,
    engineRuntimeMode,
    publishLifecycle,
    refs,
    resolveSqliteKey,
    value,
  } = input;
  refs.current.retry = value.retry;

  useLayoutEffect(() => {
    if (!publishLifecycle) return;
    if (engineRuntimeMode !== "rust-engine") {
      publishLifecycle(
        {
          activeDbName: null,
          activeSigningFingerprint: null,
          hasLifecycleOwner: false,
          runtimeState: null,
        },
        { resolveSqliteKey: null, retry: null },
      );
      return;
    }
    publishLifecycle(
      {
        activeDbName,
        activeSigningFingerprint,
        hasLifecycleOwner: true,
        runtimeState: value.state,
      },
      { resolveSqliteKey, retry: value.retry },
    );
  }, [
    activeDbName,
    activeSigningFingerprint,
    engineRuntimeMode,
    publishLifecycle,
    resolveSqliteKey,
    value.retry,
    value.state,
  ]);

  useEffect(
    () => () => {
      publishLifecycle?.(
        {
          activeDbName: null,
          activeSigningFingerprint: null,
          hasLifecycleOwner: false,
          runtimeState: null,
        },
        { resolveSqliteKey: null, retry: null },
      );
    },
    [publishLifecycle],
  );
}

function useAppEngineLiveSyncBridge(input: {
  readonly enabled: boolean;
  readonly engineClient: EngineClient | null;
  readonly signingFingerprint: string | null;
}): void {
  const hostConfig = useAppHostConfig();
  const { logError } = useLog();
  const cryptoSession = useCryptoSession();
  const runtimeSnapshot = useOptionalTearleadsRuntime();
  const syncMode = useOptionalAppSyncMode();
  useEngineLiveSync({
    apiBaseUrl: hostConfig.apiBaseUrl,
    authToken:
      cryptoSession.authToken ?? runtimeSnapshot?.auth.authToken ?? null,
    crypto: runtimeSnapshot?.crypto ?? null,
    enabled: input.enabled,
    engineClient: input.engineClient,
    isAuthenticated: cryptoSession.isAuthenticated,
    logError,
    online: runtimeSnapshot?.state.online ?? true,
    organizationId:
      cryptoSession.organizationId ??
      runtimeSnapshot?.auth.organizationId ??
      runtimeSnapshot?.auth.defaultOrganizationId ??
      null,
    signingFingerprint: input.signingFingerprint,
    syncEnabled: syncMode?.syncEnabled ?? true,
    userId: cryptoSession.userId ?? runtimeSnapshot?.auth.userId ?? null,
  });
}

interface AppRuntimeLifecycleProviderProps extends PropsWithChildren {
  readonly engineRuntimeMode?: AppEngineRuntimeMode | undefined;
}

/**
 * Mounts inside `AppRuntimeProvider` below `SystemBootstrapProvider` to drive
 * `EngineProvider` through Rust `AppRuntimeMachine` when opted into
 * `"rust-engine"` mode, mirror lifecycle readiness up to `DatabaseProvider`,
 * and coordinate Rust engine live sync.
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
  const resolveSqliteKey = useMemo(
    () =>
      localKeyringLock.createLocalKeyring
        ? createSqliteCipherKeyResolver(localKeyringLock.createLocalKeyring)
        : null,
    [localKeyringLock.createLocalKeyring],
  );
  const wipeFallbackSQLiteRuntime = useMemo(
    () =>
      hostConfig.createSQLiteRuntime ??
      (persistencePolicy.databasePersistence === "opfs-sahpool"
        ? createDefaultSQLiteRuntime
        : undefined),
    [hostConfig.createSQLiteRuntime, persistencePolicy.databasePersistence],
  );

  useRustEnginePersistentStorageRequest(
    engineRuntimeMode,
    persistencePolicy,
    log,
  );

  const activeDbName = signingFingerprint
    ? sqliteDbNameForSigningFingerprint(signingFingerprint)
    : null;
  const lifecycleInput = {
    activeDbName,
    activeSigningFingerprint: signingFingerprint,
    engineRuntimeMode,
    publishLifecycle: engineHost?.publishLifecycle,
    resolveSqliteKey,
  };
  const publisher = useEngineLifecyclePublisher(lifecycleInput);
  const value = useAppRuntimeEngineBridge({
    bootstrapSystem:
      engineRuntimeMode === "rust-engine"
        ? bootstrapRustEngineSchema
        : undefined,
    clearNativeCache: hostConfig.clearNativeCache,
    createLocalKeyring: localKeyringLock.createLocalKeyring,
    createSQLiteRuntime: wipeFallbackSQLiteRuntime,
    engineHost,
    isLocked: localKeyringLock.isLocked,
    localIdentityNamespace: hostConfig.localIdentityNamespace ?? null,
    log,
    logError,
    mode: engineRuntimeMode,
    onStateChange: publisher.onStateChange,
    persistence: persistencePolicy.databasePersistence,
    sessionRestoreSettled,
    signingFingerprint,
    systemBootstrapError: systemBootstrap.error,
    systemBootstrapStatus: systemBootstrap.status,
  });
  useCommitEngineLifecycleSnapshot({
    ...lifecycleInput,
    refs: publisher.refs,
    value,
  });
  useAppEngineLiveSyncBridge({
    enabled:
      engineRuntimeMode === "rust-engine" && value.state.status === "ready",
    engineClient: engineHost?.client ?? null,
    signingFingerprint,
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
