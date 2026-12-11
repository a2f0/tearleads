import type { EngineClient } from "@tearleads/client-sdk";
import type { DatabasePersistenceMode } from "@tearleads/client-sdk/sqlite";
import {
  type MutableRefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";
import type { LocalKeyringFactory } from "../local-keyring/localKeyringLockSupport";
import type { SystemBootstrapStatus } from "../system-bootstrap/systemBootstrapMachine";
import {
  type AsyncRuntimeStep,
  type BridgeDynamicRefs,
  startCustomPhaseEffect,
  startOpeningEnginePhase,
} from "./appRuntimeEngineEffects";
import {
  type AppRuntimeEvent,
  type AppRuntimeState,
  initialAppRuntimeState,
  transitionAppRuntimeState,
} from "./appRuntimeMachine";
import type { EngineHostContextValue } from "./EngineProvider";

export type AppEngineRuntimeMode = "legacy" | "rust-engine";

export interface AppRuntimeLifecycleContextValue {
  readonly mode: AppEngineRuntimeMode;
  readonly retry: () => void;
  readonly state: AppRuntimeState;
}

export interface UseAppRuntimeEngineBridgeInput {
  readonly bootstrapSystem?: AsyncRuntimeStep | undefined;
  readonly createLocalKeyring: LocalKeyringFactory | undefined;
  readonly engineHost: EngineHostContextValue | null;
  readonly isLocked: boolean;
  readonly localIdentityNamespace: string | null;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly mode: AppEngineRuntimeMode;
  readonly persistence: DatabasePersistenceMode;
  readonly restoreSession?: AsyncRuntimeStep | undefined;
  readonly sessionRestoreSettled: boolean;
  readonly signingFingerprint: string | null;
  readonly systemBootstrapError: unknown;
  readonly systemBootstrapStatus: SystemBootstrapStatus;
}

function useBridgeDynamicRefs(
  input: UseAppRuntimeEngineBridgeInput,
): BridgeDynamicRefs {
  const bootstrapSystem = useRef(input.bootstrapSystem);
  bootstrapSystem.current = input.bootstrapSystem;
  const createLocalKeyring = useRef(input.createLocalKeyring);
  createLocalKeyring.current = input.createLocalKeyring;
  const engineHost = useRef(input.engineHost);
  engineHost.current = input.engineHost;
  const localIdentityNamespace = useRef(input.localIdentityNamespace);
  localIdentityNamespace.current = input.localIdentityNamespace;
  const logError = useRef(input.logError);
  logError.current = input.logError;
  const persistence = useRef(input.persistence);
  persistence.current = input.persistence;
  const restoreSession = useRef(input.restoreSession);
  restoreSession.current = input.restoreSession;
  const signingFingerprint = useRef(input.signingFingerprint);
  signingFingerprint.current = input.signingFingerprint;
  return useMemo(
    () => ({
      bootstrapSystem,
      createLocalKeyring,
      engineHost,
      localIdentityNamespace,
      logError,
      persistence,
      restoreSession,
      signingFingerprint,
    }),
    [],
  );
}

function nextIdentityEvent(
  previousFingerprint: string | null,
  signingFingerprint: string | null,
): AppRuntimeEvent | null {
  if (signingFingerprint === null) {
    return previousFingerprint !== null ? { type: "identity-cleared" } : null;
  }
  if (previousFingerprint === null) {
    return { type: "identity-selected" };
  }
  if (previousFingerprint !== signingFingerprint) {
    return { type: "identity-switched" };
  }
  return null;
}

function useSyncModeLockAndIdentity(params: {
  readonly activeFingerprintRef: MutableRefObject<string | null>;
  readonly dispatch: (event: AppRuntimeEvent) => void;
  readonly engineHostRef: MutableRefObject<EngineHostContextValue | null>;
  readonly isLocked: boolean;
  readonly mode: AppEngineRuntimeMode;
  readonly mountedRef: MutableRefObject<boolean>;
  readonly previousModeRef: MutableRefObject<AppEngineRuntimeMode>;
  readonly setState: (state: AppRuntimeState) => void;
  readonly signingFingerprint: string | null;
  readonly stateRef: MutableRefObject<AppRuntimeState>;
}): void {
  const {
    activeFingerprintRef,
    dispatch,
    engineHostRef,
    isLocked,
    mode,
    mountedRef,
    previousModeRef,
    setState,
    signingFingerprint,
    stateRef,
  } = params;

  useEffect(() => {
    const previousMode = previousModeRef.current;
    previousModeRef.current = mode;

    if (mode !== "rust-engine") {
      activeFingerprintRef.current = null;
      if (previousMode !== "rust-engine") {
        return;
      }
      void engineHostRef.current?.close();
      const resetState = initialAppRuntimeState(isLocked);
      stateRef.current = resetState;
      if (mountedRef.current) {
        setState(resetState);
      }
      return;
    }

    if (isLocked) {
      activeFingerprintRef.current = signingFingerprint;
      dispatch({ type: "lock" });
      return;
    }

    if (stateRef.current.status === "locked") {
      activeFingerprintRef.current = signingFingerprint;
      dispatch({ hasIdentity: signingFingerprint !== null, type: "unlock" });
      return;
    }

    const event = nextIdentityEvent(
      activeFingerprintRef.current,
      signingFingerprint,
    );
    activeFingerprintRef.current = signingFingerprint;
    if (event) {
      dispatch(event);
    }
  }, [
    activeFingerprintRef,
    dispatch,
    engineHostRef,
    isLocked,
    mode,
    mountedRef,
    previousModeRef,
    setState,
    signingFingerprint,
    stateRef,
  ]);
}

function usePhaseSideEffects(params: {
  readonly dispatch: (event: AppRuntimeEvent) => void;
  readonly mode: AppEngineRuntimeMode;
  readonly mountedRef: MutableRefObject<boolean>;
  readonly refs: BridgeDynamicRefs;
  readonly state: AppRuntimeState;
  readonly stateRef: MutableRefObject<AppRuntimeState>;
}): void {
  const { dispatch, mode, mountedRef, refs, state, stateRef } = params;
  useEffect(() => {
    if (mode !== "rust-engine") {
      return undefined;
    }
    const generation = state.generation;
    const abortController = new AbortController();
    let cancelled = false;
    const isCurrent = () =>
      !cancelled &&
      mountedRef.current &&
      stateRef.current.generation === generation;

    let started = false;
    if (state.status === "opening_engine") {
      started = startOpeningEnginePhase({
        dispatch,
        generation,
        isCurrent,
        refs,
      });
    } else if (
      state.status === "restoring_session" ||
      state.status === "bootstrapping"
    ) {
      started = startCustomPhaseEffect({
        dispatch,
        generation,
        isCurrent,
        refs,
        signal: abortController.signal,
        status: state.status,
      });
    }
    if (!started) {
      return undefined;
    }
    return () => {
      cancelled = true;
      abortController.abort();
    };
  }, [
    dispatch,
    mode,
    mountedRef,
    refs,
    state.generation,
    state.status,
    stateRef,
  ]);
}

function useDefaultPhaseSettlement(params: {
  readonly bootstrapSystem: AsyncRuntimeStep | undefined;
  readonly dispatch: (event: AppRuntimeEvent) => void;
  readonly engineClient: EngineClient | null;
  readonly mode: AppEngineRuntimeMode;
  readonly restoreSession: AsyncRuntimeStep | undefined;
  readonly sessionRestoreSettled: boolean;
  readonly state: AppRuntimeState;
  readonly systemBootstrapError: unknown;
  readonly systemBootstrapStatus: SystemBootstrapStatus;
}): void {
  const {
    bootstrapSystem,
    dispatch,
    engineClient,
    mode,
    restoreSession,
    sessionRestoreSettled,
    state,
    systemBootstrapError,
    systemBootstrapStatus,
  } = params;

  useEffect(() => {
    if (
      mode !== "rust-engine" ||
      restoreSession !== undefined ||
      state.status !== "restoring_session" ||
      !sessionRestoreSettled
    ) {
      return;
    }
    dispatch({ generation: state.generation, type: "session-restored" });
  }, [
    dispatch,
    mode,
    restoreSession,
    sessionRestoreSettled,
    state.generation,
    state.status,
  ]);

  useEffect(() => {
    if (
      mode !== "rust-engine" ||
      bootstrapSystem !== undefined ||
      state.status !== "bootstrapping"
    ) {
      return;
    }
    if (systemBootstrapStatus === "error") {
      dispatch({
        error: unknownErrorMessage(systemBootstrapError),
        generation: state.generation,
        type: "bootstrap-failed",
      });
      return;
    }
    if (engineClient !== null) {
      dispatch({ generation: state.generation, type: "bootstrap-completed" });
    }
  }, [
    bootstrapSystem,
    dispatch,
    engineClient,
    mode,
    state.generation,
    state.status,
    systemBootstrapError,
    systemBootstrapStatus,
  ]);
}

/**
 * Coordinates the top-level Rust `AppRuntimeMachine` with `EngineProvider.open()`
 * / `close()`, session restore settlement, and bootstrap completion.
 *
 * When `mode` is `"legacy"` (default), this hook stays passive and never calls
 * `EngineProvider.open()` so the legacy SQLite worker and `/engine-worker.js`
 * never open the same OPFS database file concurrently.
 */
export function useAppRuntimeEngineBridge(
  input: UseAppRuntimeEngineBridgeInput,
): AppRuntimeLifecycleContextValue {
  const { mode } = input;
  const [state, setState] = useState<AppRuntimeState>(() =>
    initialAppRuntimeState(input.isLocked),
  );
  const stateRef = useRef<AppRuntimeState>(state);
  const mountedRef = useRef(true);
  const activeFingerprintRef = useRef<string | null>(null);
  const previousModeRef = useRef<AppEngineRuntimeMode>(mode);
  const refs = useBridgeDynamicRefs(input);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const dispatch = useCallback(
    (event: AppRuntimeEvent) => {
      const next = transitionAppRuntimeState(stateRef.current, event);
      stateRef.current = next.state;
      if (mountedRef.current && next.changed) {
        setState(next.state);
      }
      if (next.effect === "close_engine") {
        void refs.engineHost.current?.close();
      }
    },
    [refs],
  );

  useSyncModeLockAndIdentity({
    activeFingerprintRef,
    dispatch,
    engineHostRef: refs.engineHost,
    isLocked: input.isLocked,
    mode,
    mountedRef,
    previousModeRef,
    setState,
    signingFingerprint: input.signingFingerprint,
    stateRef,
  });

  usePhaseSideEffects({ dispatch, mode, mountedRef, refs, state, stateRef });

  useDefaultPhaseSettlement({
    bootstrapSystem: input.bootstrapSystem,
    dispatch,
    engineClient: input.engineHost?.client ?? null,
    mode,
    restoreSession: input.restoreSession,
    sessionRestoreSettled: input.sessionRestoreSettled,
    state,
    systemBootstrapError: input.systemBootstrapError,
    systemBootstrapStatus: input.systemBootstrapStatus,
  });

  const retry = useCallback(() => {
    if (mode !== "rust-engine") {
      return;
    }
    dispatch({
      hasIdentity: refs.signingFingerprint.current !== null,
      type: "retry",
    });
  }, [dispatch, mode, refs]);

  return useMemo<AppRuntimeLifecycleContextValue>(
    () => ({ mode, retry, state }),
    [mode, retry, state],
  );
}
