import {
  classifyDatabaseFailure,
  retryWhileDatabaseBusy,
} from "@tearleads/client-sdk/sqlite";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { subscribeEngineSliceUpdates } from "../engine/useEngineSlice";
import {
  hasSystemBootstrapCompleted,
  initialSystemBootstrapState,
  type SystemBootstrapEvent,
  type SystemBootstrapState,
  type SystemBootstrapStatus,
  transitionSystemBootstrap,
} from "./systemBootstrapMachine";
import type {
  SystemBootstrapResult,
  SystemBootstrapRunInput,
  SystemBootstrapRunOutcome,
} from "./systemBootstrapRun";
import { accountListingRetryDelayMs } from "./systemContainerBootstrap";
import {
  type SystemBootstrapPause,
  useSystemBootstrapPauses,
} from "./useSystemBootstrapPauses";

export interface SystemBootstrapContextValue {
  readonly ensureBootstrapped: () => Promise<SystemBootstrapResult>;
  readonly error: unknown;
  readonly isBootstrapping: boolean;
  readonly status: SystemBootstrapStatus;
}

interface SystemBootstrapControllerInput {
  /**
   * The pause after the nth consecutive run that could not ask the account;
   * tests shorten it.
   */
  readonly accountPauseMs?: ((unansweredRuns: number) => number) | undefined;
  /**
   * False while asking the account again cannot succeed (signed out, or
   * offline). The pause then waits, and the change back asks at once.
   */
  readonly accountReachable?: boolean | undefined;
  readonly bootstrapInput: SystemBootstrapRunInput | null;
  readonly contactsContainerId?: string | null;
  readonly enabled: boolean;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly runBootstrap: (
    input: SystemBootstrapRunInput,
  ) => Promise<SystemBootstrapRunOutcome>;
}

interface BootstrapOwner {
  readonly input: SystemBootstrapRunInput;
  readonly contactsContainerId: string | null;
}

interface BootstrapFlight {
  readonly owner: BootstrapOwner;
  readonly run: object;
  readonly promise: Promise<SystemBootstrapResult>;
}

type BootstrapMachinePort = Pick<
  ReturnType<typeof useBootstrapMachine>,
  "dispatch" | "stateRef"
>;

export function useSystemBootstrapController(
  input: SystemBootstrapControllerInput,
): SystemBootstrapContextValue {
  const { state, stateRef, dispatch } = useBootstrapMachine(input.enabled);
  const authority = useBootstrapAuthority(input);
  const { ensureBootstrapped, completedInputRef, inFlightRef } =
    useBootstrapRunner(input, authority, { dispatch, stateRef });

  useContactsPersistenceWakeup(input, authority, { dispatch, stateRef });

  const lastTargetRef = useRef<SystemBootstrapRunInput | null>(null);
  useEffect(() => {
    if (!input.enabled) {
      completedInputRef.current = null;
      lastTargetRef.current = null;
      dispatch({ type: "disable" });
      return;
    }
    const target = input.bootstrapInput;
    // Another target is another question: its pauses start over.
    if (target && !sameBootstrapTarget(lastTargetRef.current, target)) {
      dispatch({ type: "account-reset" });
    }
    lastTargetRef.current = target;
    if (!target) {
      if (!inFlightRef.current) {
        dispatch({ type: "input-missing" });
      }
      return;
    }
    if (sameBootstrapTarget(completedInputRef.current, target)) {
      dispatch({ type: "target-complete" });
      return;
    }
    // The input is rebuilt on every runtime publication. While the account
    // is being awaited for this same target, a publication that changes
    // nothing a run reads must not ask again before the pause ends.
    if (pauseStandsFor(stateRef.current, target)) return;

    void ensureBootstrapped();
  }, [
    completedInputRef,
    dispatch,
    ensureBootstrapped,
    inFlightRef,
    input.bootstrapInput,
    input.enabled,
    stateRef,
  ]);

  useEffect(() => {
    if (
      state !== stateRef.current ||
      state.status !== "waiting" ||
      !state.attempt?.wakePending ||
      !runBelongsToOwner(state.attempt.run, authority.latestRef.current)
    )
      return;
    const next = dispatch({ run: state.attempt.run, type: "wake-consumed" });
    if (next !== state) void ensureBootstrapped();
  }, [authority, dispatch, ensureBootstrapped, state, stateRef]);

  // A busy pause belongs to the input that ran; the account pause to its
  // target, whichever rebuilt input now names it.
  const pauseIsCurrent = useCallback(
    (pause: SystemBootstrapPause) => {
      const latest = authority.latestRef.current;
      return pause.type === "busy-pause-ended"
        ? runBelongsToOwner(pause.run, latest)
        : sameBootstrapTarget(runInput(pause.run), latest?.input ?? null);
    },
    [authority],
  );
  useSystemBootstrapPauses({
    accountPauseMs: input.accountPauseMs ?? accountListingRetryDelayMs,
    accountReachable: input.accountReachable ?? true,
    dispatch,
    ensureBootstrapped,
    pauseIsCurrent,
    state,
    stateRef,
  });

  return useMemo(
    () => toContextValue(state, ensureBootstrapped),
    [ensureBootstrapped, state],
  );
}

function useContactsPersistenceWakeup(
  input: SystemBootstrapControllerInput,
  authority: ReturnType<typeof useBootstrapAuthority>,
  {
    dispatch,
    stateRef,
  }: Pick<ReturnType<typeof useBootstrapMachine>, "dispatch" | "stateRef">,
) {
  useEffect(() => {
    const source = input.bootstrapInput;
    const containerId = input.contactsContainerId;
    const owner = authority.latestRef.current;
    if (!input.enabled || !source?.bootstrapContacts || !containerId || !owner)
      return;
    let active = true;
    const wake = () => {
      if (!active || !authority.isCurrent(owner)) return;
      const current = stateRef.current;
      const run =
        current.status === "running"
          ? current.run
          : current.status === "waiting"
            ? current.attempt?.run
            : null;
      if (run && runBelongsToOwner(run, owner)) {
        dispatch({ run, type: "contacts-persisted" });
      }
    };
    const unsubscribe = source.tearleads.documents.subscribe(
      (document) => {
        if (
          document.documentKind !== "contact" ||
          document.containerId !== containerId
        ) {
          return;
        }
        wake();
      },
      { containerId },
    );
    const unsubscribeEngine = source.engineClient
      ? subscribeEngineSliceUpdates(source.engineClient, "contacts", wake, {
          containerId,
        })
      : null;
    return () => {
      active = false;
      unsubscribe();
      unsubscribeEngine?.();
    };
  }, [
    dispatch,
    input.bootstrapInput,
    input.contactsContainerId,
    input.enabled,
    authority,
    stateRef,
  ]);
}

function useBootstrapAuthority(input: SystemBootstrapControllerInput) {
  const latestRef = useRef<BootstrapOwner | null>(null);
  const mountedRef = useRef(false);
  useLayoutEffect(() => {
    mountedRef.current = true;
    const source = input.enabled ? input.bootstrapInput : null;
    const contactsContainerId = input.contactsContainerId ?? null;
    if (!source) latestRef.current = null;
    else if (
      latestRef.current?.input !== source ||
      latestRef.current.contactsContainerId !== contactsContainerId
    ) {
      latestRef.current = { input: source, contactsContainerId };
    }
    // Strict Mode may immediately reattach the same owner. Explicit disable
    // clears it above, so re-enabling an identical input has a fresh lifetime.
    return () => {
      mountedRef.current = false;
    };
  }, [input.bootstrapInput, input.contactsContainerId, input.enabled]);
  const isCurrent = useCallback(
    (owner: BootstrapOwner) =>
      mountedRef.current && latestRef.current === owner,
    [],
  );
  return useMemo(() => ({ latestRef, mountedRef, isCurrent }), [isCurrent]);
}

function runBelongsToOwner(run: object, owner: BootstrapOwner | null): boolean {
  return owner !== null && "owner" in run && run.owner === owner;
}

/** The input a run was started for. */
function runInput(run: object): SystemBootstrapRunInput | null {
  return bootstrapRuns.get(run)?.input ?? null;
}

/** Every run tag this module made, with the owner it ran for. */
const bootstrapRuns = new WeakMap<object, BootstrapOwner>();

/**
 * Whether the machine awaits the account for `target` itself: the same
 * target, still signed in. A run for a signed-out device asks nobody.
 */
function pauseStandsFor(
  state: SystemBootstrapState,
  target: SystemBootstrapRunInput,
): boolean {
  return (
    state.status === "awaiting-account" &&
    target.appData.auth.isAuthenticated &&
    sameBootstrapTarget(runInput(state.run), target)
  );
}

function useBootstrapRunner(
  input: SystemBootstrapControllerInput,
  authority: ReturnType<typeof useBootstrapAuthority>,
  { dispatch, stateRef }: BootstrapMachinePort,
) {
  const completedInputRef = useRef<SystemBootstrapRunInput | null>(null);
  const inFlightRef = useRef<BootstrapFlight | null>(null);
  const ensureBootstrapped =
    useCallback(async (): Promise<SystemBootstrapResult> => {
      const owner = authority.latestRef.current;
      if (!owner || !authority.isCurrent(owner))
        return { completed: false, skipped: true };
      while (inFlightRef.current) {
        const flight = inFlightRef.current;
        const state = stateRef.current;
        if (
          flight.owner === owner &&
          state.status === "running" &&
          state.run === flight.run
        )
          return flight.promise;
        await flight.promise;
        if (!authority.isCurrent(owner))
          return { completed: false, skipped: true };
      }
      if (sameBootstrapTarget(completedInputRef.current, owner.input))
        return { completed: true };
      const run = { owner };
      bootstrapRuns.set(run, owner);
      dispatch({ run, type: "run-started" });
      const promise = bootstrapAttempt(
        { logError: input.logError, runBootstrap: input.runBootstrap },
        owner,
        run,
        authority,
        dispatch,
        () => {
          completedInputRef.current = owner.input;
        },
      ).finally(() => {
        if (inFlightRef.current?.promise === promise)
          inFlightRef.current = null;
      });
      inFlightRef.current = { owner, run, promise };
      return promise;
    }, [authority, dispatch, input.logError, input.runBootstrap, stateRef]);
  return { ensureBootstrapped, completedInputRef, inFlightRef };
}

function sameBootstrapTarget(
  completed: SystemBootstrapRunInput | null,
  next: SystemBootstrapRunInput | null,
): boolean {
  // Snapshot objects change during ordinary runtime publication. Only reuse a
  // completed target within the SDK, domain and store that actually ran it.
  return (
    completed !== null &&
    next !== null &&
    completed.targetKey === next.targetKey &&
    completed.tearleads === next.tearleads &&
    completed.appData.state.domainScope === next.appData.state.domainScope &&
    completed.containerContentsStore === next.containerContentsStore
  );
}

function bootstrapAttempt(
  input: Pick<SystemBootstrapControllerInput, "runBootstrap" | "logError">,
  owner: BootstrapOwner,
  run: object,
  authority: ReturnType<typeof useBootstrapAuthority>,
  dispatch: BootstrapMachinePort["dispatch"],
  complete: () => void,
): Promise<SystemBootstrapResult> {
  const superseded = () => {
    if (authority.isCurrent(owner)) return false;
    if (authority.mountedRef.current)
      dispatch({
        inputMissing: authority.latestRef.current === null,
        run,
        type: "run-superseded",
      });
    return true;
  };
  // Publish the flight before calling work that can synchronously notify.
  return Promise.resolve()
    .then(() => {
      if (!authority.isCurrent(owner)) return "incomplete" as const;
      return retryWhileDatabaseBusy(() => input.runBootstrap(owner.input), {
        isCurrent: () => authority.isCurrent(owner),
      });
    })
    .then((outcome): SystemBootstrapResult => {
      if (superseded()) return { completed: false, skipped: true };
      if (outcome === "complete") {
        complete();
        dispatch({ run, type: "run-succeeded" });
        return { completed: true };
      }
      dispatch({
        run,
        type:
          outcome === "account-unknown"
            ? "run-account-unknown"
            : "run-incomplete",
      });
      return { completed: false };
    })
    .catch((error: unknown): SystemBootstrapResult => {
      if (superseded()) return { completed: false, error };
      if (classifyDatabaseFailure(error) === "busy") {
        dispatch({ run, type: "run-busy" });
        return { completed: false };
      }
      input.logError("Failed to bootstrap system containers", error);
      dispatch({ error, run, type: "run-failed" });
      return { completed: false, error };
    });
}

function useBootstrapMachine(enabled: boolean) {
  const [state, setState] = useState(() =>
    initialSystemBootstrapState(enabled),
  );
  const stateRef = useRef(state);
  const dispatch = useCallback((event: SystemBootstrapEvent) => {
    const next = transitionSystemBootstrap(stateRef.current, event);
    stateRef.current = next;
    setState(next);
    return next;
  }, []);
  return { state, stateRef, dispatch };
}

function toContextValue(
  state: SystemBootstrapState,
  ensureBootstrapped: () => Promise<SystemBootstrapResult>,
): SystemBootstrapContextValue {
  return {
    ensureBootstrapped,
    error: state.status === "error" ? state.error : null,
    // Only the first provisioning run gates the UI. Re-runs after a completed
    // bootstrap (e.g. a container converging local-only -> synced re-keys the
    // target) reconcile in the background without blanking an open mini-app.
    isBootstrapping:
      state.status === "running" && !hasSystemBootstrapCompleted(state),
    status: state.status,
  };
}
