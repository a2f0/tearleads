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

const BUSY_SYSTEM_BOOTSTRAP_RETRY_MS = 1_000;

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
   * offline). The pause then waits; the change back makes a new input,
   * which starts a run.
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
  const {
    ensureBootstrapped,
    completedInputRef,
    inFlightRef,
    unansweredRunsRef,
  } = useBootstrapRunner(input, authority, { dispatch, stateRef });

  useContactsPersistenceWakeup(input, authority, { dispatch, stateRef });

  useEffect(() => {
    if (!input.enabled) {
      completedInputRef.current = null;
      unansweredRunsRef.current = 0;
      dispatch({ type: "disable" });
      return;
    }
    if (!input.bootstrapInput) {
      // A sign-out or another account starts its pauses over.
      unansweredRunsRef.current = 0;
      if (!inFlightRef.current) {
        dispatch({ type: "input-missing" });
      }
      return;
    }
    if (
      matchesCompletedBootstrap(completedInputRef.current, input.bootstrapInput)
    ) {
      unansweredRunsRef.current = 0;
      dispatch({ type: "target-complete" });
      return;
    }

    void ensureBootstrapped();
  }, [
    completedInputRef,
    dispatch,
    ensureBootstrapped,
    inFlightRef,
    input.bootstrapInput,
    input.enabled,
    unansweredRunsRef,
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

  usePauseThenRun({
    accountReachable: input.accountReachable ?? true,
    authority,
    dispatch,
    ensureBootstrapped,
    state,
    stateRef,
  });

  return useMemo(
    () => toContextValue(state, ensureBootstrapped),
    [ensureBootstrapped, state],
  );
}

/** The pause a state is in: whose it is, how long, and the event ending it. */
function pendingPause(
  state: SystemBootstrapState,
  accountReachable: boolean,
): {
  readonly ms: number;
  readonly run: object;
  readonly type: "account-pause-ended" | "busy-pause-ended";
} | null {
  if (state.status === "waiting" && state.attempt?.busyRetryPending) {
    return {
      ms: BUSY_SYSTEM_BOOTSTRAP_RETRY_MS,
      run: state.attempt.run,
      type: "busy-pause-ended",
    };
  }
  if (state.status === "awaiting-account" && accountReachable) {
    return { ms: state.pauseMs, run: state.run, type: "account-pause-ended" };
  }
  return null;
}

/**
 * Entering a paused state starts its pause, and the pause ending starts the
 * next run. Keyed on the state itself, so a newer pause replaces this one's
 * timer; the event carries the run that paused, so a timer that outlives its
 * state ends nothing.
 */
function usePauseThenRun(input: {
  readonly accountReachable: boolean;
  readonly authority: ReturnType<typeof useBootstrapAuthority>;
  readonly dispatch: BootstrapMachinePort["dispatch"];
  readonly ensureBootstrapped: () => Promise<SystemBootstrapResult>;
  readonly state: SystemBootstrapState;
  readonly stateRef: BootstrapMachinePort["stateRef"];
}) {
  const {
    accountReachable,
    authority,
    dispatch,
    ensureBootstrapped,
    state,
    stateRef,
  } = input;
  useEffect(() => {
    const pause =
      state === stateRef.current ? pendingPause(state, accountReachable) : null;
    if (!pause || !runBelongsToOwner(pause.run, authority.latestRef.current)) {
      return;
    }
    const timer = setTimeout(() => {
      const before = stateRef.current;
      const next = dispatch({ run: pause.run, type: pause.type });
      if (next !== before) void ensureBootstrapped();
    }, pause.ms);
    return () => clearTimeout(timer);
  }, [
    accountReachable,
    authority,
    dispatch,
    ensureBootstrapped,
    state,
    stateRef,
  ]);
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
    const unsubscribe = source.tearleads.documents.subscribe(
      (document) => {
        if (
          !active ||
          !authority.isCurrent(owner) ||
          document.documentKind !== "contact" ||
          document.containerId !== containerId
        )
          return;
        const current = stateRef.current;
        const run =
          current.status === "running"
            ? current.run
            : current.status === "waiting"
              ? current.attempt?.run
              : null;
        if (run && runBelongsToOwner(run, owner))
          dispatch({ run, type: "contacts-persisted" });
      },
      { containerId },
    );
    return () => {
      active = false;
      unsubscribe();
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

function useBootstrapRunner(
  input: SystemBootstrapControllerInput,
  authority: ReturnType<typeof useBootstrapAuthority>,
  { dispatch, stateRef }: BootstrapMachinePort,
) {
  const completedInputRef = useRef<SystemBootstrapRunInput | null>(null);
  const inFlightRef = useRef<BootstrapFlight | null>(null);
  // Consecutive runs the account could not answer; any other ending resets
  // it. It only sizes the next pause.
  const unansweredRunsRef = useRef(0);
  const accountPauseMs = input.accountPauseMs ?? accountListingRetryDelayMs;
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
      if (matchesCompletedBootstrap(completedInputRef.current, owner.input))
        return { completed: true };
      const run = { owner };
      dispatch({ run, type: "run-started" });
      const promise = bootstrapAttempt(
        { logError: input.logError, runBootstrap: input.runBootstrap },
        owner,
        run,
        authority,
        dispatch,
        (outcome) => {
          if (outcome === "complete") completedInputRef.current = owner.input;
          if (outcome !== "account-unknown") {
            unansweredRunsRef.current = 0;
            return 0;
          }
          unansweredRunsRef.current += 1;
          return accountPauseMs(unansweredRunsRef.current);
        },
      ).finally(() => {
        if (inFlightRef.current?.promise === promise)
          inFlightRef.current = null;
      });
      inFlightRef.current = { owner, run, promise };
      return promise;
    }, [
      accountPauseMs,
      authority,
      dispatch,
      input.logError,
      input.runBootstrap,
      stateRef,
    ]);
  return {
    ensureBootstrapped,
    completedInputRef,
    inFlightRef,
    unansweredRunsRef,
  };
}

function matchesCompletedBootstrap(
  completed: SystemBootstrapRunInput | null,
  next: SystemBootstrapRunInput,
): boolean {
  // Snapshot objects change during ordinary runtime publication. Only reuse a
  // completed target within the SDK, domain and store that actually ran it.
  return (
    completed !== null &&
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
  /** Records how the run ended; returns the pause an unanswered run takes. */
  settle: (outcome: SystemBootstrapRunOutcome | "failed") => number,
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
      const pauseMs = settle(outcome);
      if (outcome === "complete") {
        dispatch({ run, type: "run-succeeded" });
        return { completed: true };
      }
      dispatch(
        outcome === "account-unknown"
          ? { pauseMs, run, type: "run-account-unknown" }
          : { run, type: "run-incomplete" },
      );
      return { completed: false };
    })
    .catch((error: unknown): SystemBootstrapResult => {
      if (superseded()) return { completed: false, error };
      if (classifyDatabaseFailure(error) === "busy") {
        dispatch({ run, type: "run-busy" });
        return { completed: false };
      }
      settle("failed");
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
