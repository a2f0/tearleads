import { useEffect, useRef } from "react";
import type {
  SystemBootstrapEvent,
  SystemBootstrapState,
} from "./systemBootstrapMachine";

const BUSY_SYSTEM_BOOTSTRAP_RETRY_MS = 1_000;

/** The pause a state is in: whose it is, how long, and the event ending it. */
export interface SystemBootstrapPause {
  readonly ms: number;
  readonly run: object;
  readonly type: "account-pause-ended" | "busy-pause-ended";
}

function pendingPause(
  state: SystemBootstrapState,
  accountReachable: boolean,
  accountPauseMs: (unansweredRuns: number) => number,
): SystemBootstrapPause | null {
  if (state.status === "waiting" && state.attempt?.busyRetryPending) {
    return {
      ms: BUSY_SYSTEM_BOOTSTRAP_RETRY_MS,
      run: state.attempt.run,
      type: "busy-pause-ended",
    };
  }
  if (state.status === "awaiting-account" && accountReachable) {
    return {
      ms: accountPauseMs(state.unansweredRuns),
      run: state.run,
      type: "account-pause-ended",
    };
  }
  return null;
}

interface PauseInput {
  readonly accountPauseMs: (unansweredRuns: number) => number;
  /** False while asking the account cannot succeed: signed out, or offline. */
  readonly accountReachable: boolean;
  readonly dispatch: (event: SystemBootstrapEvent) => SystemBootstrapState;
  readonly ensureBootstrapped: () => Promise<unknown>;
  /** Whether the pause still belongs to what the controller would run. */
  readonly pauseIsCurrent: (pause: SystemBootstrapPause) => boolean;
  readonly state: SystemBootstrapState;
  readonly stateRef: { readonly current: SystemBootstrapState };
}

/**
 * Entering a paused state starts its pause, and the pause ending starts the
 * next run. Keyed on the state itself, so a newer pause replaces this one's
 * timer; the event carries the run that paused, so a timer that outlives its
 * state ends nothing.
 *
 * The account pause waits while the account cannot be reached, and starts
 * over: when it can be reached again the account is asked at once, and an
 * ask that then goes unanswered takes the shortest pause.
 */
export function useSystemBootstrapPauses(input: PauseInput): void {
  const {
    accountPauseMs,
    accountReachable,
    dispatch,
    ensureBootstrapped,
    pauseIsCurrent,
    state,
    stateRef,
  } = input;
  useEffect(() => {
    const pause =
      state === stateRef.current
        ? pendingPause(state, accountReachable, accountPauseMs)
        : null;
    if (!pause || !pauseIsCurrent(pause)) return;
    const timer = setTimeout(() => {
      const before = stateRef.current;
      const next = dispatch({ run: pause.run, type: pause.type });
      if (next !== before) void ensureBootstrapped();
    }, pause.ms);
    return () => clearTimeout(timer);
  }, [
    accountPauseMs,
    accountReachable,
    dispatch,
    ensureBootstrapped,
    pauseIsCurrent,
    state,
    stateRef,
  ]);

  const wasReachableRef = useRef(accountReachable);
  useEffect(() => {
    const wasReachable = wasReachableRef.current;
    wasReachableRef.current = accountReachable;
    if (!accountReachable) {
      dispatch({ type: "account-reset" });
      return;
    }
    const current = stateRef.current;
    if (wasReachable || current.status !== "awaiting-account") return;
    const next = dispatch({ run: current.run, type: "account-pause-ended" });
    if (next !== current) void ensureBootstrapped();
  }, [accountReachable, dispatch, ensureBootstrapped, stateRef]);
}
