import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import { PROVISIONED_SYSTEM_CONTAINER_SPECS } from "@tearleads/app-domain/stores/systemContainers";
import {
  type BlobStoreFactory,
  createBrowserNetworkStatusSource,
  createEncryptedBlobStore,
  createEngineRuntimeShell,
  createLazyEncryptedBlobStore,
  type EngineShellDocumentFinalVoidUpdateIdsLoader,
  type EngineShellSessionRenewer,
  type LocalKeyPurpose,
  type LocalKeyring,
  type Tearleads,
} from "@tearleads/client-sdk";
import {
  type Context,
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { CreateNetworkStatusFn } from "../../host/AppHostConfig";
import { getApiRequestMetrics } from "../api/apiRequestMetrics";
import { useAppHostConfig } from "../host/AppHostConfigProvider";
import { useDetectDeviceDescriptor } from "../host/useDetectDeviceDescriptor";
import { useLocalKeyringLock } from "../local-keyring/LocalKeyringLockProvider";
import { LOCAL_BLOB_STORE_SCOPE_NAMESPACE } from "../local-keyring/localKeyringScopes";
import { useLog } from "../logging/LogProvider";
import { useSyncMode } from "../sync-mode/SyncModeProvider";
import { appThumbnailOptions } from "./thumbnails/appThumbnailOptions";
import { useThumbnailPreferenceSync } from "./thumbnails/thumbnailPreference";
import { useSdkDiagnostics } from "./useSdkDiagnostics";
import { useTearleadsExternalValue } from "./useTearleadsSubscription";

const SdkContext = createContext<Tearleads | null>(null);
const DEVELOPMENT_LOCAL_STORAGE_KEY = "development-key";
const DEVELOPMENT_HOSTNAMES = new Set([
  "",
  "0.0.0.0",
  "127.0.0.1",
  "::1",
  "localhost",
]);

type TearleadsRuntimeInput = ReturnType<Tearleads["runtime"]["input"]>;

export type RuntimeSnapshot = Omit<TearleadsRuntimeInput, "auth" | "infra"> & {
  readonly auth: TearleadsRuntimeInput["auth"] & {
    readonly authToken: string | null;
  };
  readonly infra: TearleadsRuntimeInput["infra"] & {
    readonly dbId: string | null;
  };
};

const RuntimeContext = createContext<RuntimeSnapshot | null>(null);
const SessionExpiredRenewerContext = createContext<
  ((renewer: EngineShellSessionRenewer | null) => void) | null
>(null);
const DocumentFinalVoidUpdateIdsLoaderContext = createContext<
  ((loader: EngineShellDocumentFinalVoidUpdateIdsLoader | null) => void) | null
>(null);

function allowDevelopmentBlobStoreFallback(): boolean {
  if (typeof location !== "object") {
    return false;
  }

  return DEVELOPMENT_HOSTNAMES.has(location.hostname);
}

function createDevelopmentBlobStoreFactory(): BlobStoreFactory {
  if (!allowDevelopmentBlobStoreFallback()) {
    throw new Error(
      "AppHostConfig.createBlobStore is required outside local development.",
    );
  }

  return (namespace) =>
    createEncryptedBlobStore(namespace, {
      key: DEVELOPMENT_LOCAL_STORAGE_KEY,
    });
}

function localBlobStoreKeyPurpose(namespace: string): LocalKeyPurpose {
  return `blob-store:${namespace}`;
}

function createLocalKeyringBlobStoreFactory(input: {
  readonly createLocalKeyring: () => LocalKeyring;
}): BlobStoreFactory {
  let keyring: LocalKeyring | null = null;
  let keyDerivationQueue: Promise<void> = Promise.resolve();

  function deriveBlobStoreKey(namespace: string) {
    const operation = keyDerivationQueue.then(async () => {
      keyring ??= input.createLocalKeyring();
      const session = await keyring.getOrCreateSession({
        namespace: LOCAL_BLOB_STORE_SCOPE_NAMESPACE,
      });
      try {
        return await session.deriveKey(localBlobStoreKeyPurpose(namespace));
      } finally {
        session.dispose();
      }
    });

    keyDerivationQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  return (namespace) =>
    createLazyEncryptedBlobStore(namespace, () =>
      deriveBlobStoreKey(namespace),
    );
}

// Binds the SDK's connectivity state to the host's network source. The source
// is the browser default (navigator.onLine + window online/offline events)
// unless the shell injects one — Capacitor does, backed by @capacitor/network,
// because the Android WebView's navigator.onLine reports offline while the
// device is genuinely connected.
function useNetworkStatusBinding(
  tearleads: Tearleads,
  createNetworkStatus: CreateNetworkStatusFn | undefined,
  log: (message: string) => void,
): void {
  useEffect(() => {
    let cancelled = false;
    const source =
      createNetworkStatus?.() ?? createBrowserNetworkStatusSource();

    // Record how the source reads connectivity, so a support log shows whether
    // (e.g.) the native connectivity plugin is active or the shell fell back to
    // navigator.onLine — the difference between a real offline and a false one.
    // Guarded so a resolve after unmount (or a StrictMode remount) does not log.
    source
      .diagnose?.()
      .then((snapshot) => {
        if (!cancelled) {
          log(`Network source: ${snapshot}`);
        }
      })
      .catch(() => {});

    // Tell the SDK whether this source continuously governs connectivity. Both
    // the browser source and native OS-backed sources do: a backend failure must
    // not flip connectivity and disable their recovery loops while the device's
    // connection itself has not changed.
    tearleads.network.setConnectivityAuthoritative(
      source.authoritative ?? false,
    );

    // Seed from the source before subscribing, replacing the SDK constructor's
    // navigator.onLine read (wrong on Capacitor Android). An async native
    // source seeds optimistically here and corrects via the first emission.
    tearleads.network.setOnline(source.getOnline());

    const unsubscribe = source.subscribe((online) => {
      tearleads.network.setOnline(online);
    });

    return () => {
      cancelled = true;
      unsubscribe();
      source.dispose?.();
    };
  }, [createNetworkStatus, log, tearleads]);
}

// `tearleads` is created once per provider via useState and never changes, so
// the only thing that re-runs this effect is a remount of the same instance —
// the effect dependency cannot carry a different instance, so there is no
// instance-swap path to dispose here.
function useTearleadsDisposeOnUnmount(tearleads: Tearleads): void {
  const disposeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    // A remount (including StrictMode's dev double-invoke) re-runs this setup
    // and cancels a dispose queued by the previous cleanup: the tree is alive,
    // so the SDK and its sync coordinator must keep running.
    if (disposeTimerRef.current !== null) {
      clearTimeout(disposeTimerRef.current);
      disposeTimerRef.current = null;
    }

    return () => {
      // Defer to a macrotask. StrictMode unmounts then immediately remounts in
      // the same tick, which cancels this; a real unmount has no remount, so the
      // deferred dispose fires and the coordinator pump cannot outlive the tree.
      disposeTimerRef.current = setTimeout(() => {
        disposeTimerRef.current = null;
        tearleads.dispose();
      }, 0);
    };
  }, [tearleads]);
}

function useNetworkTransitionLog(tearleads: Tearleads): void {
  const { log } = useLog();

  useEffect(
    () =>
      tearleads.network.subscribe((online) => {
        log(online ? "Network online" : "Network offline");
      }),
    [log, tearleads],
  );
}

function useBlobStoreFactory(
  createBlobStore: BlobStoreFactory | undefined,
  createLocalKeyring: (() => LocalKeyring) | undefined,
): BlobStoreFactory {
  return useMemo((): BlobStoreFactory => {
    if (createBlobStore) {
      return createBlobStore;
    }

    if (createLocalKeyring) {
      return createLocalKeyringBlobStoreFactory({
        createLocalKeyring,
      });
    }

    return createDevelopmentBlobStoreFactory();
  }, [createBlobStore, createLocalKeyring]);
}

function useRuntimeSnapshot(tearleads: Tearleads): RuntimeSnapshot {
  const runtimeVersion = useTearleadsExternalValue(
    tearleads.runtime.subscribe,
    () => tearleads.runtime.version,
  );
  const runtimeInput = useMemo(
    () => tearleads.runtime.input(),
    [runtimeVersion, tearleads],
  );
  const runtimeAuth = useMemo(
    () => ({
      ...runtimeInput.auth,
      authToken: tearleads.session.authToken,
    }),
    [runtimeInput.auth, tearleads.session.authToken],
  );
  const runtimeInfra = useMemo(
    () => ({
      ...runtimeInput.infra,
      dbId: tearleads.database.id,
    }),
    [runtimeInput.infra, tearleads.database.id],
  );
  return useMemo<RuntimeSnapshot>(
    () => ({
      ...runtimeInput,
      auth: runtimeAuth,
      infra: runtimeInfra,
    }),
    [runtimeInput, runtimeAuth, runtimeInfra],
  );
}

function useRegisteredRef<T>() {
  const ref = useRef<T | null>(null);
  const register = useCallback((value: T | null) => {
    ref.current = value;
  }, []);
  return [ref, register] as const;
}

function useRegisterContextCallback<T>(
  context: Context<((value: T | null) => void) | null>,
  value: T | null,
): void {
  const register = useContext(context);
  // Register in useLayoutEffect so parent host bindings are installed before
  // any descendant useEffect runs (including across StrictMode remounts).
  useLayoutEffect(() => {
    if (!register) return;
    register(value);
    return () => {
      register(null);
    };
  }, [register, value]);
}

export function TearleadsProvider({ children }: PropsWithChildren) {
  const hostConfig = useAppHostConfig();
  const detectDeviceDescriptor = useDetectDeviceDescriptor();
  const localKeyringLock = useLocalKeyringLock();
  const { log, logError } = useLog();
  const { syncEnabled } = useSyncMode();
  const blobStoreFactory = useBlobStoreFactory(
    hostConfig.createBlobStore,
    localKeyringLock.createLocalKeyring,
  );
  const [sessionExpiredRenewerRef, registerSessionExpiredRenewer] =
    useRegisteredRef<EngineShellSessionRenewer>();
  const [
    documentFinalVoidUpdateIdsLoaderRef,
    registerDocumentFinalVoidUpdateIdsLoader,
  ] = useRegisteredRef<EngineShellDocumentFinalVoidUpdateIdsLoader>();
  const [tearleads] = useState(() => {
    const instance = createEngineRuntimeShell({
      apiBaseUrl: hostConfig.apiBaseUrl,
      apiRequestMetrics: getApiRequestMetrics(
        hostConfig.apiBaseUrl,
        hostConfig.localIdentityNamespace,
      ),
      blobStoreFactory,
      detectDeviceDescriptor,
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      loadDocumentFinalVoidUpdateIds: (documentId) =>
        documentFinalVoidUpdateIdsLoaderRef.current?.(documentId) ??
        Promise.resolve(null),
      logger: { log, logError },
      onSessionExpired: () =>
        sessionExpiredRenewerRef.current?.() ?? Promise.resolve(null),
      peerScope: hostConfig.localIdentityNamespace,
      probeApiNetworkFailures: hostConfig.probeApiNetworkFailures,
      // Every new organization is born with the Explorer Trash bin in the same
      // provisioning transaction as the org itself.
      provisionedSystemContainers: PROVISIONED_SYSTEM_CONTAINER_SPECS,
      ...appThumbnailOptions(),
    });
    // Apply the persisted preference before the first runtime.input() (read
    // below), so the initial render and every child provider mount consistent
    // with it — a persisted "local-only" preference never triggers a first-
    // render sync attempt or an extra render pass. Runtime toggles go through
    // the effect below.
    instance.session.setSyncEnabled(syncEnabled);
    return instance;
  });
  const runtimeSnapshot = useRuntimeSnapshot(tearleads);

  // Keep the SDK in sync with runtime preference toggles (the initial value is
  // applied at construction above). Folded into the resolved runtime
  // `state.online`, so the reconciler and upload paths pause in local-only mode;
  // the events WebSocket is gated separately just below.
  useEffect(() => {
    tearleads.session.setSyncEnabled(syncEnabled);
  }, [syncEnabled, tearleads]);

  useNetworkStatusBinding(tearleads, hostConfig.createNetworkStatus, log);
  useThumbnailPreferenceSync(tearleads.thumbnails);
  useNetworkTransitionLog(tearleads);
  useSdkDiagnostics(tearleads, hostConfig.diagnostics);
  useTearleadsDisposeOnUnmount(tearleads);

  return (
    <SdkContext.Provider value={tearleads}>
      <SessionExpiredRenewerContext.Provider
        value={registerSessionExpiredRenewer}
      >
        <DocumentFinalVoidUpdateIdsLoaderContext.Provider
          value={registerDocumentFinalVoidUpdateIdsLoader}
        >
          <RuntimeContext.Provider value={runtimeSnapshot}>
            {children}
          </RuntimeContext.Provider>
        </DocumentFinalVoidUpdateIdsLoaderContext.Provider>
      </SessionExpiredRenewerContext.Provider>
    </SdkContext.Provider>
  );
}

/**
 * Registers the active host's final void-verdict reader (for example,
 * `listEngineDocumentFinalVoidUpdateIds` on the active Rust `EngineClient`)
 * with the enclosing `TearleadsProvider` so edit attribution excludes locally
 * voided updates.
 */
export function useRegisterDocumentFinalVoidUpdateIdsLoader(
  loader: EngineShellDocumentFinalVoidUpdateIdsLoader | null,
): void {
  useRegisterContextCallback(DocumentFinalVoidUpdateIdsLoaderContext, loader);
}

/**
 * Registers the active host's 401 session renewer (for example, Rust
 * `EngineClient` re-authentication) with the enclosing `TearleadsProvider`.
 */
export function useRegisterSessionExpiredRenewer(
  renewer: EngineShellSessionRenewer | null,
): void {
  useRegisterContextCallback(SessionExpiredRenewerContext, renewer);
}

export function useOptionalTearleads(): Tearleads | null {
  return useContext(SdkContext);
}

export function useTearleads(): Tearleads {
  const context = useContext(SdkContext);
  if (!context) {
    throw new Error("useTearleads must be used within a TearleadsProvider.");
  }

  return context;
}

export function useOptionalTearleadsRuntime(): RuntimeSnapshot | null {
  return useContext(RuntimeContext);
}

export function useTearleadsRuntime(): RuntimeSnapshot {
  const context = useContext(RuntimeContext);
  if (!context) {
    throw new Error(
      "useTearleadsRuntime must be used within a TearleadsProvider.",
    );
  }

  return context;
}

async function rustEngineOverlayExecSql(): Promise<never> {
  throw new Error(
    "Direct SQLite execSql is unavailable in rust-engine mode; dispatch via EngineClient instead.",
  );
}

/**
 * Overlays Rust-engine database readiness (`dbStatus`, `dbId`) onto
 * `RuntimeContext` when legacy `DatabaseProvider` is disabled in
 * `"rust-engine"` mode so every `useTearleadsRuntime()` consumer unlocks on
 * Rust engine schema readiness without touching legacy SQLite state.
 *
 * When legacy SQLite is not open (`baseRuntime.infra.dbStatus !== "ready"`),
 * `infra.execSql` is replaced with a failing stub so an unmigrated caller that
 * gates on `dbStatus === "ready"` fails loudly instead of running against a
 * closed legacy database.
 */
export function TearleadsRuntimeInfraOverlay({
  blobStore,
  children,
  dbId,
  dbStatus,
}: PropsWithChildren<{
  readonly blobStore?: RuntimeSnapshot["infra"]["blobStore"] | undefined;
  readonly dbId: string | null;
  readonly dbStatus: RuntimeSnapshot["infra"]["dbStatus"];
}>) {
  const baseRuntime = useContext(RuntimeContext);
  const overriddenRuntime = useMemo<RuntimeSnapshot | null>(() => {
    if (!baseRuntime) {
      return null;
    }
    const nextBlobStore = blobStore ?? baseRuntime.infra.blobStore;
    if (
      baseRuntime.infra.dbStatus === dbStatus &&
      baseRuntime.infra.dbId === dbId &&
      baseRuntime.infra.blobStore === nextBlobStore
    ) {
      return baseRuntime;
    }
    const execSql: RuntimeSnapshot["infra"]["execSql"] =
      baseRuntime.infra.dbStatus === "ready"
        ? baseRuntime.infra.execSql
        : rustEngineOverlayExecSql;
    return {
      ...baseRuntime,
      infra: {
        ...baseRuntime.infra,
        blobStore: nextBlobStore,
        dbId,
        dbStatus,
        execSql,
      },
    };
  }, [baseRuntime, blobStore, dbId, dbStatus]);

  if (!overriddenRuntime) {
    return <>{children}</>;
  }

  return (
    <RuntimeContext.Provider value={overriddenRuntime}>
      {children}
    </RuntimeContext.Provider>
  );
}
