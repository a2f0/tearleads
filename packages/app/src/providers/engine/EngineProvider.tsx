import type { EngineClient } from "@tearleads/client-sdk";
import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useAppHostConfig } from "../host/AppHostConfigProvider";
import {
  type EngineProviderEvent,
  type EngineProviderState,
  type EngineProviderTarget,
  engineProviderWait,
  INITIAL_ENGINE_PROVIDER_STATE,
  transitionEngineProviderState,
} from "./engineProviderMachine";
import {
  createEngineTeardownTracker,
  deleteEngineTargetViaHost,
  type EngineHostSnapshot,
  type EngineLifecycleControls,
  type EngineLifecycleSnapshot,
  INITIAL_LIFECYCLE_SNAPSHOT,
  sameLifecycleSnapshot,
} from "./engineProviderTeardown";
import type { EngineHostContextValue } from "./engineProviderTypes";
import { RustEngineDatabaseOverlay } from "./RustEngineDatabaseOverlay";
import {
  type EngineProviderRefs,
  useEngineDeleteActions,
  useEngineOpenAction,
} from "./useEngineProviderActions";

export type { EngineHostContextValue, EngineHostSnapshot };

const EngineHostContext = createContext<EngineHostContextValue | null>(null);

function useEngineProviderRefs(): EngineProviderRefs {
  const stateRef = useRef<EngineProviderState>(INITIAL_ENGINE_PROVIDER_STATE);
  const lifecycleSnapshotRef = useRef<EngineLifecycleSnapshot>(
    INITIAL_LIFECYCLE_SNAPSHOT,
  );
  const lifecycleControlsRef = useRef<EngineLifecycleControls>({
    reopen: null,
    retry: null,
  });
  const listenersRef = useRef(new Set<() => void>());
  const teardownRef = useRef(createEngineTeardownTracker());
  const requestIdRef = useRef(0);
  const mountedRef = useRef(true);
  return useMemo<EngineProviderRefs>(
    () => ({
      lifecycleControlsRef,
      lifecycleSnapshotRef,
      listenersRef,
      mountedRef,
      requestIdRef,
      stateRef,
      teardownRef,
    }),
    [],
  );
}

function useEngineProviderStore() {
  const [state, setState] = useState<EngineProviderState>(
    INITIAL_ENGINE_PROVIDER_STATE,
  );
  const [lifecycleSnapshot, setLifecycleSnapshot] =
    useState<EngineLifecycleSnapshot>(INITIAL_LIFECYCLE_SNAPSHOT);
  const refs = useEngineProviderRefs();

  const notifyListeners = useCallback(() => {
    for (const listener of Array.from(refs.listenersRef.current)) {
      try {
        listener();
      } catch {
        // Subscriber errors must not prevent sibling readiness checks.
      }
    }
  }, [refs]);

  const applyEvent = useCallback(
    (event: EngineProviderEvent): ReadonlyArray<EngineClient> => {
      const next = transitionEngineProviderState(refs.stateRef.current, event);
      if (
        next.state === refs.stateRef.current &&
        next.closeClients.length === 0
      ) {
        return next.closeClients;
      }
      refs.stateRef.current = next.state;
      if (refs.mountedRef.current) setState(next.state);
      notifyListeners();
      return next.closeClients;
    },
    [notifyListeners, refs],
  );

  const publishLifecycle = useCallback(
    (snapshot: EngineLifecycleSnapshot, controls: EngineLifecycleControls) => {
      refs.lifecycleControlsRef.current = controls;
      if (sameLifecycleSnapshot(refs.lifecycleSnapshotRef.current, snapshot)) {
        return;
      }
      refs.lifecycleSnapshotRef.current = snapshot;
      if (refs.mountedRef.current) setLifecycleSnapshot(snapshot);
      notifyListeners();
    },
    [notifyListeners, refs],
  );

  const reopenLifecycle = useCallback(() => {
    refs.lifecycleControlsRef.current.reopen?.();
  }, [refs]);
  const retryLifecycle = useCallback(() => {
    refs.lifecycleControlsRef.current.retry?.();
  }, [refs]);
  const getHostSnapshot = useCallback<() => EngineHostSnapshot>(
    () => ({
      engineState: refs.stateRef.current,
      lifecycle: refs.lifecycleSnapshotRef.current,
    }),
    [refs],
  );
  const subscribeHostState = useCallback(
    (listener: () => void) => {
      refs.listenersRef.current.add(listener);
      return () => {
        refs.listenersRef.current.delete(listener);
      };
    },
    [refs],
  );

  return {
    applyEvent,
    getHostSnapshot,
    lifecycleSnapshot,
    notifyListeners,
    publishLifecycle,
    refs,
    reopenLifecycle,
    retryLifecycle,
    setState,
    state,
    subscribeHostState,
  };
}

function useEngineCloseAndCleanup(input: {
  readonly applyEvent: (
    event: EngineProviderEvent,
  ) => ReadonlyArray<EngineClient>;
  readonly notifyListeners: () => void;
  readonly refs: EngineProviderRefs;
  readonly setState: (state: EngineProviderState) => void;
}) {
  const { applyEvent, notifyListeners, refs, setState } = input;

  const close = useCallback(async () => {
    refs.requestIdRef.current += 1;
    const toClose = applyEvent({ type: "CLOSED" });
    const tracker = refs.teardownRef.current;
    if (toClose.length > 0) {
      await tracker.trackTeardown(tracker.closeClientsBestEffort(toClose));
    }
    await tracker.awaitPendingTeardowns();
  }, [applyEvent, refs]);

  const terminateNow = useCallback(() => {
    refs.requestIdRef.current += 1;
    const toClose = transitionEngineProviderState(refs.stateRef.current, {
      type: "CLOSED",
    });
    refs.stateRef.current = toClose.state;
    if (refs.mountedRef.current) setState(toClose.state);
    refs.teardownRef.current.terminateClients(toClose.closeClients);
    notifyListeners();
  }, [notifyListeners, refs, setState]);

  useEffect(() => {
    refs.mountedRef.current = true;
    return () => {
      refs.mountedRef.current = false;
      refs.requestIdRef.current += 1;
      const toClose = transitionEngineProviderState(refs.stateRef.current, {
        type: "CLOSED",
      });
      refs.stateRef.current = toClose.state;
      void refs.teardownRef.current.closeClientsBestEffort(
        toClose.closeClients,
      );
    };
  }, [refs]);

  return { close, terminateNow };
}

/**
 * Owns the host's reactive Rust {@link EngineClient} lifecycle inside the app
 * runtime tree, consuming {@link AppHostConfigOptions.createEngineClient} and
 * {@link AppHostConfigOptions.deleteEngineDatabase}, tagging every async open
 * and delete with a monotonic request id so stale opens close cleanly on
 * supersede or unmount, and exposing `DatabaseContext` + runtime infra overlay
 * directly to descendants.
 */
export function EngineProvider({ children }: PropsWithChildren) {
  const {
    createEngineClient: rawCreateEngineClient,
    deleteEngineDatabase,
    localIdentityNamespace,
    storagePersistence,
    transparencyTrustManifestJson,
  } = useAppHostConfig();
  const createEngineClient = useMemo(
    () =>
      rawCreateEngineClient && transparencyTrustManifestJson !== undefined
        ? (options: Parameters<typeof rawCreateEngineClient>[0]) =>
            rawCreateEngineClient({
              ...options,
              transparencyTrustManifestJson,
            })
        : rawCreateEngineClient,
    [rawCreateEngineClient, transparencyTrustManifestJson],
  );
  const store = useEngineProviderStore();
  const { applyEvent, refs } = store;

  const deleteViaHost = useCallback(
    (target: EngineProviderTarget) =>
      deleteEngineTargetViaHost({ deleteEngineDatabase, target }),
    [deleteEngineDatabase],
  );

  const { close, terminateNow } = useEngineCloseAndCleanup(store);
  const open = useEngineOpenAction({
    applyEvent,
    createEngineClient,
    refs,
  });
  const { deleteDatabase, purgeIdentityDatabase } = useEngineDeleteActions({
    applyEvent,
    deleteViaHost,
    localIdentityNamespace,
    refs,
    storagePersistence,
  });

  const value = useMemo<EngineHostContextValue>(
    () => ({
      available: createEngineClient !== undefined,
      client: store.state.status === "ready" ? store.state.client : null,
      close,
      deleteDatabase,
      getHostSnapshot: store.getHostSnapshot,
      lifecycleSnapshot: store.lifecycleSnapshot,
      open,
      publishLifecycle: store.publishLifecycle,
      purgeIdentityDatabase,
      reopenLifecycle: store.reopenLifecycle,
      retryLifecycle: store.retryLifecycle,
      state: store.state,
      subscribeHostState: store.subscribeHostState,
      terminateNow,
      engineWait: engineProviderWait(store.state),
    }),
    [
      close,
      createEngineClient,
      deleteDatabase,
      open,
      purgeIdentityDatabase,
      store.getHostSnapshot,
      store.lifecycleSnapshot,
      store.publishLifecycle,
      store.reopenLifecycle,
      store.retryLifecycle,
      store.state,
      store.subscribeHostState,
      terminateNow,
    ],
  );

  return (
    <EngineHostContext.Provider value={value}>
      <RustEngineDatabaseOverlay engineHost={value}>
        {children}
      </RustEngineDatabaseOverlay>
    </EngineHostContext.Provider>
  );
}

/** Returns the active Rust engine host context, or `null` outside `EngineProvider`. */
export function useOptionalEngineHost(): EngineHostContextValue | null {
  return useContext(EngineHostContext);
}
