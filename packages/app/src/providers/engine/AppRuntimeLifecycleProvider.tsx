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
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";
import { useCryptoSession } from "../crypto/CryptoSessionProvider";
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
import { ensureUnauthenticatedEngineSyncActive } from "./engineAuthSessionHelpers";
import {
  type AppEngineRuntimeMode,
  type AppRuntimeLifecycleContextValue,
  useAppRuntimeEngineBridge,
} from "./useAppRuntimeEngineBridge";
import { useEngineHttpMetricsBridge } from "./useEngineHttpMetricsBridge";
import { useEngineLiveSync } from "./useEngineLiveSync";
import { useEngineThumbnailRunner } from "./useEngineThumbnailRunner";

export type { AppEngineRuntimeMode, AppRuntimeLifecycleContextValue };

const AppRuntimeLifecycleContext =
  createContext<AppRuntimeLifecycleContextValue | null>(null);

async function logRustEnginePreSchemaCharacteristics(
  client: EngineClient,
  log: (message: string) => void,
): Promise<void> {
  try {
    const result = await client.dispatch({
      method: "getDatabaseCharacteristics",
    });
    if (result.kind !== "databaseCharacteristics") {
      return;
    }
    const { tableCount, tables, totalRowCount } = result.characteristics;
    if (tableCount === 0) {
      log("Database characteristics (pre-schema): no tables");
      return;
    }
    log(
      `Database characteristics (pre-schema): ${tableCount} table(s), ${totalRowCount} row(s) total`,
    );
    for (const table of tables) {
      log(`  ${table.name}: ${table.rowCount} row(s)`);
    }
  } catch (error: unknown) {
    log(
      `Failed to read database characteristics: ${unknownErrorMessage(error)}`,
    );
  }
}

async function bootstrapRustEngineSchema(
  client: EngineClient,
  signal: AbortSignal,
  options: {
    readonly apiBaseUrl: string;
    readonly dbName: string | null;
    readonly log: (message: string) => void;
    readonly signingFingerprint: string | null;
  },
): Promise<void> {
  if (signal.aborted) {
    return;
  }
  await logRustEnginePreSchemaCharacteristics(client, options.log);
  if (signal.aborted) {
    return;
  }
  const result = await client.dispatch({ method: "migrateSchema" });
  if (result.kind !== "migrated") {
    throw new Error(
      `Unexpected Rust engine migrateSchema response kind: ${result.kind}`,
    );
  }
  if (!signal.aborted) {
    await ensureUnauthenticatedEngineSyncActive(
      client,
      options.apiBaseUrl,
      options.signingFingerprint,
    ).catch(() => undefined);
  }
  if (!signal.aborted && options.dbName) {
    options.log(`Database initialized successfully: ${options.dbName}`);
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
}

interface LifecyclePublisherRefs {
  activeDbName: string | null;
  activeSigningFingerprint: string | null;
  engineRuntimeMode: AppEngineRuntimeMode;
  publishLifecycle: EngineHostContextValue["publishLifecycle"] | undefined;
  reopen: () => void;
  retry: () => void;
}

function useEngineLifecyclePublisher(input: EngineLifecyclePublisherInput) {
  const {
    activeDbName,
    activeSigningFingerprint,
    engineRuntimeMode,
    publishLifecycle,
  } = input;
  const refs = useRef<LifecyclePublisherRefs>({
    activeDbName,
    activeSigningFingerprint,
    engineRuntimeMode,
    publishLifecycle,
    reopen: () => undefined,
    retry: () => undefined,
  });
  refs.current.activeDbName = activeDbName;
  refs.current.activeSigningFingerprint = activeSigningFingerprint;
  refs.current.engineRuntimeMode = engineRuntimeMode;
  refs.current.publishLifecycle = publishLifecycle;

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
        { reopen: cur.reopen, retry: cur.retry },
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
    value,
  } = input;
  refs.current.reopen = value.reopen;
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
        { reopen: null, retry: null },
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
      { reopen: value.reopen, retry: value.retry },
    );
  }, [
    activeDbName,
    activeSigningFingerprint,
    engineRuntimeMode,
    publishLifecycle,
    value.reopen,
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
        { reopen: null, retry: null },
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

function useEngineStoragePersistence(
  hostConfig: ReturnType<typeof useAppHostConfig>,
  engineRuntimeMode: AppEngineRuntimeMode,
  log: (message: string) => void,
) {
  const persistencePolicy = useMemo(
    () => resolveStoragePersistencePolicy(hostConfig.storagePersistence),
    [hostConfig.storagePersistence],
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
  return { persistencePolicy, wipeFallbackSQLiteRuntime };
}

interface AppRuntimeLifecycleProviderProps extends PropsWithChildren {
  readonly engineRuntimeMode?: AppEngineRuntimeMode | undefined;
}

/**
 * Mounts inside `AppRuntimeProvider` below `SystemBootstrapProvider` to drive
 * `EngineProvider` through Rust `AppRuntimeMachine` (default `"rust-engine"`
 * mode), mirror lifecycle readiness up to `DatabaseProvider`, and coordinate
 * Rust engine live sync.
 */
export function AppRuntimeLifecycleProvider({
  children,
  engineRuntimeMode = "rust-engine",
}: AppRuntimeLifecycleProviderProps) {
  const hostConfig = useAppHostConfig();
  const localKeyringLock = useLocalKeyringLock();
  const { log, logError } = useLog();
  const engineHost = useOptionalEngineHost();
  const { signingFingerprint } = useIdentity();
  const { sessionRestoreSettled } = useCryptoSession();
  const systemBootstrap = useSystemBootstrap();
  const { persistencePolicy, wipeFallbackSQLiteRuntime } =
    useEngineStoragePersistence(hostConfig, engineRuntimeMode, log);

  const activeDbName = signingFingerprint
    ? sqliteDbNameForSigningFingerprint(signingFingerprint)
    : null;
  const lifecycleInput = {
    activeDbName,
    activeSigningFingerprint: signingFingerprint,
    engineRuntimeMode,
    publishLifecycle: engineHost?.publishLifecycle,
  };
  const publisher = useEngineLifecyclePublisher(lifecycleInput);
  const bootstrapRustEngine = useCallback(
    (client: EngineClient, signal: AbortSignal) =>
      bootstrapRustEngineSchema(client, signal, {
        apiBaseUrl: hostConfig.apiBaseUrl,
        dbName: activeDbName,
        log,
        signingFingerprint,
      }),
    [activeDbName, hostConfig.apiBaseUrl, log, signingFingerprint],
  );
  useEngineHttpMetricsBridge({
    apiBaseUrl: hostConfig.apiBaseUrl,
    engineClient:
      engineRuntimeMode === "rust-engine" ? (engineHost?.client ?? null) : null,
    localIdentityNamespace: hostConfig.localIdentityNamespace,
    signingFingerprint,
  });
  const value = useAppRuntimeEngineBridge({
    bootstrapSystem:
      engineRuntimeMode === "rust-engine" ? bootstrapRustEngine : undefined,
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
  useEngineThumbnailRunner({
    enabled:
      engineRuntimeMode === "rust-engine" && value.state.status === "ready",
    engineClient: engineHost?.client ?? null,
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
