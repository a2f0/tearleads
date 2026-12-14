import type { EngineClient } from "@tearleads/client-sdk";
import {
  type MutableRefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";
import type { SystemBootstrapStatus } from "../system-bootstrap/systemBootstrapMachine";
import {
  type AsyncRuntimeStep,
  type BridgeDynamicRefs,
  startCustomPhaseEffect,
  startOpeningEnginePhase,
  type UseAppRuntimeEngineBridgeInput,
  useBridgeDynamicRefs,
} from "./appRuntimeEngineEffects";
import { createAppRuntimeEngineKeyResolver } from "./appRuntimeEngineKeys";
import {
  type AppRuntimeEvent,
  type AppRuntimeState,
  initialAppRuntimeState,
  transitionAppRuntimeState,
} from "./appRuntimeMachine";

export type { UseAppRuntimeEngineBridgeInput };

export type AppEngineRuntimeMode = "legacy" | "rust-engine";

export interface AppRuntimeLifecycleContextValue {
  readonly mode: AppEngineRuntimeMode;
  readonly reopen: () => void;
  readonly retry: () => void;
  readonly state: AppRuntimeState;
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
  readonly isLocked: boolean;
  readonly mode: AppEngineRuntimeMode;
  readonly previousModeRef: MutableRefObject<AppEngineRuntimeMode>;
  readonly signingFingerprint: string | null;
  readonly stateRef: MutableRefObject<AppRuntimeState>;
}): void {
  const {
    activeFingerprintRef,
    dispatch,
    isLocked,
    mode,
    previousModeRef,
    signingFingerprint,
    stateRef,
  } = params;

  useEffect(() => {
    const previousMode = previousModeRef.current;
    previousModeRef.current = mode;

    if (mode !== "rust-engine") {
      activeFingerprintRef.current = null;
      if (previousMode === "rust-engine") {
        // Leave rust-engine mode through the single state machine writer so
        // generations stay strictly monotonic and any open engine closes.
        dispatch(isLocked ? { type: "lock" } : { type: "identity-cleared" });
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
    isLocked,
    mode,
    previousModeRef,
    signingFingerprint,
    stateRef,
  ]);
}

interface PhaseEffectBaseParams {
  readonly dispatch: (event: AppRuntimeEvent) => void;
  readonly mode: AppEngineRuntimeMode;
  readonly mountedRef: MutableRefObject<boolean>;
  readonly refs: BridgeDynamicRefs;
  readonly state: AppRuntimeState;
  readonly stateRef: MutableRefObject<AppRuntimeState>;
}

// Kept separate from `engineClient` so opening a new identity (which flips
// the previous client to `null` as `EngineProvider` enters `opening`) never
// cancels or restarts the in-flight open for this generation.
function useOpeningEngineEffect(params: PhaseEffectBaseParams): void {
  const { dispatch, mode, mountedRef, refs, state, stateRef } = params;
  useEffect(() => {
    if (mode !== "rust-engine" || state.status !== "opening_engine") {
      return undefined;
    }
    const generation = state.generation;
    let cancelled = false;
    const started = startOpeningEnginePhase({
      dispatch,
      generation,
      isCurrent: () =>
        !cancelled &&
        mountedRef.current &&
        stateRef.current.generation === generation,
      refs,
    });
    if (!started) {
      return undefined;
    }
    return () => {
      cancelled = true;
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

// Depends on `engineClient` so a custom restore/bootstrap step cannot wedge
// if `EngineProvider` commits `client` on the render after `engine-opened`.
function useCustomPostOpenPhaseEffect(
  params: PhaseEffectBaseParams & {
    readonly engineClient: EngineClient | null;
  },
): void {
  const { dispatch, engineClient, mode, mountedRef, refs, state, stateRef } =
    params;
  useEffect(() => {
    if (
      mode !== "rust-engine" ||
      !engineClient ||
      (state.status !== "restoring_session" && state.status !== "bootstrapping")
    ) {
      return undefined;
    }
    const generation = state.generation;
    const abortController = new AbortController();
    let cancelled = false;
    const started = startCustomPhaseEffect({
      client: engineClient,
      dispatch,
      generation,
      isCurrent: () =>
        !cancelled &&
        mountedRef.current &&
        stateRef.current.generation === generation,
      refs,
      signal: abortController.signal,
      status: state.status,
    });
    if (!started) {
      return undefined;
    }
    return () => {
      cancelled = true;
      abortController.abort();
    };
  }, [
    dispatch,
    engineClient,
    mode,
    mountedRef,
    refs,
    state.generation,
    state.status,
    stateRef,
  ]);
}

function usePhaseSideEffects(
  params: PhaseEffectBaseParams & {
    readonly engineClient: EngineClient | null;
  },
): void {
  useOpeningEngineEffect(params);
  useCustomPostOpenPhaseEffect(params);
}

function useDefaultPhaseSettlement(params: {
  readonly bootstrapSystem: AsyncRuntimeStep | undefined;
  readonly dispatch: (event: AppRuntimeEvent) => void;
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
    if (systemBootstrapStatus === "ready") {
      dispatch({ generation: state.generation, type: "bootstrap-completed" });
    }
  }, [
    bootstrapSystem,
    dispatch,
    mode,
    state.generation,
    state.status,
    systemBootstrapError,
    systemBootstrapStatus,
  ]);
}

function useLifecycleRecoveryControls(
  dispatch: (event: AppRuntimeEvent) => void,
  mode: AppEngineRuntimeMode,
  refs: BridgeDynamicRefs,
  stateRef: MutableRefObject<AppRuntimeState>,
): { readonly reopen: () => void; readonly retry: () => void } {
  const reopen = useCallback(() => {
    if (mode !== "rust-engine" || refs.signingFingerprint.current === null)
      return;
    refs.peerSeedOwner.current = {};
    const status = stateRef.current.status;
    if (status === "error") {
      dispatch({ hasIdentity: true, type: "retry" });
    } else if (
      status === "ready" ||
      status === "restoring_session" ||
      status === "bootstrapping"
    ) {
      dispatch({ type: "identity-switched" });
    }
  }, [dispatch, mode, refs, stateRef]);

  const retry = useCallback(() => {
    if (mode !== "rust-engine") return;
    dispatch({
      hasIdentity: refs.signingFingerprint.current !== null,
      type: "retry",
    });
  }, [dispatch, mode, refs]);

  return { reopen, retry };
}

/**
 * Coordinates the top-level Rust `AppRuntimeMachine` with `EngineProvider.open()`
 * / `close()`, session restore settlement, and bootstrap completion.
 *
 * When `mode` is `"legacy"`, this hook stays passive and never calls
 * `EngineProvider.open()` so the legacy SQLite worker and `/engine-worker.js`
 * never open the same OPFS database file concurrently.
 */
export function useAppRuntimeEngineBridge(
  input: UseAppRuntimeEngineBridgeInput,
): AppRuntimeLifecycleContextValue {
  const { createLocalKeyring, mode } = input;
  const [state, setState] = useState<AppRuntimeState>(() =>
    initialAppRuntimeState(input.isLocked),
  );
  const stateRef = useRef<AppRuntimeState>(state);
  const onStateChangeRef = useRef(input.onStateChange);
  onStateChangeRef.current = input.onStateChange;
  const mountedRef = useRef(true);
  const activeFingerprintRef = useRef<string | null>(null);
  const previousModeRef = useRef<AppEngineRuntimeMode>(mode);
  const keyResolver = useMemo(
    () => createAppRuntimeEngineKeyResolver(createLocalKeyring),
    [createLocalKeyring],
  );
  const refs = useBridgeDynamicRefs(input, keyResolver);

  useEffect(() => {
    return () => {
      keyResolver.dispose();
    };
  }, [keyResolver]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const dispatch = useCallback(
    (event: AppRuntimeEvent) => {
      if (
        event.type === "identity-cleared" ||
        event.type === "identity-switched" ||
        event.type === "lock"
      ) {
        refs.peerSeedOwner.current = {};
      }
      const next = transitionAppRuntimeState(stateRef.current, event);
      stateRef.current = next.state;
      if (mountedRef.current && next.changed) {
        onStateChangeRef.current?.(next.state);
        setState(next.state);
      }
      if (next.effect === "close_engine") {
        void refs.engineHost.current?.close().catch((error: unknown) => {
          refs.logError.current("Failed to close Rust engine", error);
        });
      }
    },
    [refs],
  );

  useSyncModeLockAndIdentity({
    activeFingerprintRef,
    dispatch,
    isLocked: input.isLocked,
    mode,
    previousModeRef,
    signingFingerprint: input.signingFingerprint,
    stateRef,
  });

  usePhaseSideEffects({
    dispatch,
    engineClient: input.engineHost?.client ?? null,
    mode,
    mountedRef,
    refs,
    state,
    stateRef,
  });

  useDefaultPhaseSettlement({
    bootstrapSystem: input.bootstrapSystem,
    dispatch,
    mode,
    restoreSession: input.restoreSession,
    sessionRestoreSettled: input.sessionRestoreSettled,
    state,
    systemBootstrapError: input.systemBootstrapError,
    systemBootstrapStatus: input.systemBootstrapStatus,
  });

  const { reopen, retry } = useLifecycleRecoveryControls(
    dispatch,
    mode,
    refs,
    stateRef,
  );

  return useMemo<AppRuntimeLifecycleContextValue>(
    () => ({ mode, reopen, retry, state }),
    [mode, reopen, retry, state],
  );
}
