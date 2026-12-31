import type { EngineClient } from "@tearleads/client-sdk";
import { resolveStoragePersistencePolicy } from "@tearleads/client-sdk/sqlite";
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
import { useCryptoSession } from "../../crypto/CryptoSessionProvider";
import { sqliteDbNameForSigningFingerprint } from "../../db/sqliteDbName";
import { useOptionalAppSyncMode } from "../../host/AppCapabilitiesProvider";
import { useAppHostConfig } from "../../host/AppHostConfigProvider";
import { useIdentity } from "../../identity/IdentityProvider";
import { useLocalKeyringLock } from "../../local-keyring/LocalKeyringLockProvider";
import { useLog } from "../../logging/LogProvider";
import {
  useOptionalTearleads,
  useOptionalTearleadsRuntime,
} from "../../sdk/TearleadsProvider";
import { useSystemBootstrap } from "../../system-bootstrap/SystemBootstrapProvider";
import {
  type EngineHostContextValue,
  useOptionalEngineHost,
} from "../EngineProvider";
import { useBackgroundSyncBridge } from "../sync/useBackgroundSyncBridge";
import { useEngineLiveSync } from "../sync/useEngineLiveSync";
import { useEngineThumbnailRunner } from "../thumbnails/useEngineThumbnailRunner";
import { useEngineHttpMetricsBridge } from "../useEngineHttpMetricsBridge";
import {
  bootstrapRustEngineSchema,
  useRustEnginePersistentStorageRequest,
} from "./appRuntimeLifecycleBootstrap";
import {
  type AppRuntimeLifecycleContextValue,
  useAppRuntimeEngineBridge,
} from "./useAppRuntimeEngineBridge";

export type { AppRuntimeLifecycleContextValue };

const AppRuntimeLifecycleContext =
  createContext<AppRuntimeLifecycleContextValue | null>(null);

interface EngineLifecyclePublisherInput {
  readonly activeDbName: string | null;
  readonly activeSigningFingerprint: string | null;
  readonly publishLifecycle:
    | EngineHostContextValue["publishLifecycle"]
    | undefined;
}

interface LifecyclePublisherRefs {
  activeDbName: string | null;
  activeSigningFingerprint: string | null;
  publishLifecycle: EngineHostContextValue["publishLifecycle"] | undefined;
  reopen: () => void;
  retry: () => void;
}

function useEngineLifecyclePublisher(input: EngineLifecyclePublisherInput) {
  const { activeDbName, activeSigningFingerprint, publishLifecycle } = input;
  const refs = useRef<LifecyclePublisherRefs>({
    activeDbName,
    activeSigningFingerprint,
    publishLifecycle,
    reopen: () => undefined,
    retry: () => undefined,
  });
  refs.current.activeDbName = activeDbName;
  refs.current.activeSigningFingerprint = activeSigningFingerprint;
  refs.current.publishLifecycle = publishLifecycle;

  const onStateChange = useCallback(
    (nextState: AppRuntimeLifecycleContextValue["state"]) => {
      const cur = refs.current;
      if (!cur.publishLifecycle) {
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
    publishLifecycle,
    refs,
    value,
  } = input;
  refs.current.reopen = value.reopen;
  refs.current.retry = value.retry;

  useLayoutEffect(() => {
    if (!publishLifecycle) return;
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
  readonly localIdentityRestoreSettled: boolean;
  readonly persistence: ReturnType<
    typeof resolveStoragePersistencePolicy
  >["databasePersistence"];
  readonly signingFingerprint: string | null;
}): void {
  const hostConfig = useAppHostConfig();
  const localKeyringLock = useLocalKeyringLock();
  const { log, logError } = useLog();
  const cryptoSession = useCryptoSession();
  const runtimeSnapshot = useOptionalTearleadsRuntime();
  const syncMode = useOptionalAppSyncMode();
  const session = useOptionalTearleads()?.session;
  const authToken =
    cryptoSession.authToken ?? runtimeSnapshot?.auth.authToken ?? null;
  const organizationId =
    cryptoSession.organizationId ??
    runtimeSnapshot?.auth.organizationId ??
    runtimeSnapshot?.auth.defaultOrganizationId ??
    null;
  const syncEnabled = syncMode?.syncEnabled ?? true;
  const userId = cryptoSession.userId ?? runtimeSnapshot?.auth.userId ?? null;
  useEngineLiveSync({
    apiBaseUrl: hostConfig.apiBaseUrl,
    authToken,
    crypto: runtimeSnapshot?.crypto ?? null,
    enabled: input.enabled,
    engineClient: input.engineClient,
    isAuthenticated: cryptoSession.isAuthenticated,
    log,
    logError,
    // The renewal reads the stored device and sends nothing for a removed one.
    // It ends the session with that reason, which every sign-in view explains.
    onDeviceRemoved: () => void session?.renewExpired(),
    online: runtimeSnapshot?.state.online ?? true,
    organizationId,
    signingFingerprint: input.signingFingerprint,
    subscribeHostConnection: hostConfig.subscribeHostConnection,
    syncEnabled,
    transparencyTrustManifestJson: hostConfig.transparencyTrustManifestJson,
    userId,
  });
  useBackgroundSyncBridge({
    apiBaseUrl: hostConfig.apiBaseUrl,
    authToken,
    controller: hostConfig.backgroundSyncController,
    createLocalKeyring: localKeyringLock.createLocalKeyring,
    crypto: runtimeSnapshot?.crypto ?? null,
    engineClient: input.engineClient,
    isAuthenticated: cryptoSession.isAuthenticated,
    isLocked: localKeyringLock.isLocked,
    localIdentityNamespace: hostConfig.localIdentityNamespace ?? null,
    localIdentityRestoreSettled: input.localIdentityRestoreSettled,
    logError,
    organizationId,
    persistence: input.persistence,
    pinCodeEnabled: localKeyringLock.pinCodeEnabled,
    runtimeReady: input.enabled,
    sessionRestoreSettled: cryptoSession.sessionRestoreSettled,
    signingFingerprint: input.signingFingerprint,
    subscribeHostConnection: hostConfig.subscribeHostConnection,
    syncEnabled,
    transparencyTrustManifestJson: hostConfig.transparencyTrustManifestJson,
    userId,
  });
}

function useEngineStoragePersistence(
  hostConfig: ReturnType<typeof useAppHostConfig>,
  log: (message: string) => void,
) {
  const persistencePolicy = useMemo(
    () => resolveStoragePersistencePolicy(hostConfig.storagePersistence),
    [hostConfig.storagePersistence],
  );
  useRustEnginePersistentStorageRequest(persistencePolicy, log);
  return { persistencePolicy };
}

/**
 * Mounts inside `AppRuntimeProvider` below `SystemBootstrapProvider` to drive
 * `EngineProvider` through Rust `AppRuntimeMachine`, mirror lifecycle readiness
 * up to `EngineProvider`'s `DatabaseContext`, and coordinate Rust engine live
 * sync and background thumbnail rendering.
 */
export function AppRuntimeLifecycleProvider({ children }: PropsWithChildren) {
  const hostConfig = useAppHostConfig();
  const localKeyringLock = useLocalKeyringLock();
  const { log, logError } = useLog();
  const engineHost = useOptionalEngineHost();
  const { localIdentityRestoreSettled, signingFingerprint } = useIdentity();
  const { sessionRestoreSettled } = useCryptoSession();
  const systemBootstrap = useSystemBootstrap();
  const { persistencePolicy } = useEngineStoragePersistence(hostConfig, log);

  const activeDbName = signingFingerprint
    ? sqliteDbNameForSigningFingerprint(signingFingerprint)
    : null;
  const lifecycleInput = {
    activeDbName,
    activeSigningFingerprint: signingFingerprint,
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
    engineClient: engineHost?.client ?? null,
    localIdentityNamespace: hostConfig.localIdentityNamespace,
    signingFingerprint,
  });
  const value = useAppRuntimeEngineBridge({
    bootstrapSystem: bootstrapRustEngine,
    clearNativeCache: hostConfig.clearNativeCache,
    createLocalKeyring: localKeyringLock.createLocalKeyring,
    engineHost,
    isLocked: localKeyringLock.isLocked,
    localIdentityNamespace: hostConfig.localIdentityNamespace ?? null,
    log,
    logError,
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
    enabled: value.state.status === "ready",
    engineClient: engineHost?.client ?? null,
    localIdentityRestoreSettled,
    persistence: persistencePolicy.databasePersistence,
    signingFingerprint,
  });
  useEngineThumbnailRunner({
    enabled: value.state.status === "ready",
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
