import { getRustRuntimeViewModelClient } from "@tearleads/app-domain/utils/rustViewModels";
import {
  CoreSystemBootstrapStatus,
  SystemBootstrapEventKind,
} from "@tearleads/core";

// The system bootstrap status as an explicit state machine backed by
// `tearleads-viewmodels`. The React controller in SystemBootstrapProvider
// dispatches events; nothing here touches React.
//
// Each invocation gets a fresh tag (`run`), even when it reuses its input.
// Results carry that tag and only the currently running attempt may finish, so a
// late result from an earlier run never lands after a reset or a newer run.

export type SystemBootstrapStatus =
  | "idle"
  | "waiting"
  | "running"
  | "ready"
  | "error"
  | "awaiting-account";

/**
 * Whether a bootstrap in this status has neither completed nor a run in
 * flight: it waits for its inputs, the device or the account, or its last run
 * failed. What needs the bootstrap complete does not start on it now.
 */
export function isSystemBootstrapHeld(status: SystemBootstrapStatus): boolean {
  return (
    status === "waiting" || status === "awaiting-account" || status === "error"
  );
}

/** Identity of one provisioning invocation, not its reusable input. */
export type SystemBootstrapRunTag = object;

interface SystemBootstrapAttempt {
  readonly busyRetryPending?: boolean | undefined;
  readonly run: SystemBootstrapRunTag;
  readonly wakePending: boolean;
}

// `hasCompleted` latches once the first provisioning run for this scope
// completes. The gate (isBootstrapping) only blanks the mini-app for that
// initial run; later re-runs triggered by a converging container's syncState
// change must not unmount an already-hydrated Explorer back to a loading
// screen. `idle` has never completed and `ready` always has, so neither carries
// the latch.
export type SystemBootstrapState =
  | { readonly status: "idle" }
  | {
      readonly status: "waiting";
      readonly hasCompleted: boolean;
      readonly attempt: SystemBootstrapAttempt | null;
    }
  | {
      readonly status: "running";
      readonly hasCompleted: boolean;
      readonly run: SystemBootstrapRunTag;
      readonly wakePending: boolean;
    }
  | { readonly status: "ready" }
  | {
      readonly status: "error";
      readonly error: unknown;
      readonly hasCompleted: boolean;
    }
  /**
   * A signed-in run could not learn what the account holds, so it made no
   * Contacts. Entering this state starts a pause of `pauseMs`; only that
   * pause, tagged with the run that could not ask, ends it into a new run.
   */
  | {
      readonly status: "awaiting-account";
      readonly hasCompleted: boolean;
      readonly pauseMs: number;
      readonly run: SystemBootstrapRunTag;
    };

export type SystemBootstrapEvent =
  /** The provider was disabled: forget everything. */
  | { readonly type: "disable" }
  /** The inputs a run needs are not all available yet. */
  | { readonly type: "input-missing" }
  /** The current input's target already completed. */
  | { readonly type: "target-complete" }
  | { readonly type: "run-started"; readonly run: SystemBootstrapRunTag }
  | { readonly type: "run-succeeded"; readonly run: SystemBootstrapRunTag }
  /** The run finished without provisioning everything (e.g. no self contact). */
  | { readonly type: "run-incomplete"; readonly run: SystemBootstrapRunTag }
  /** SQLite stayed busy behind another tab's transaction: pause, then retry. */
  | { readonly type: "run-busy"; readonly run: SystemBootstrapRunTag }
  | { readonly type: "busy-pause-ended"; readonly run: SystemBootstrapRunTag }
  /** The account could not say what it holds: pause `pauseMs`, then ask again. */
  | {
      readonly type: "run-account-unknown";
      readonly run: SystemBootstrapRunTag;
      readonly pauseMs: number;
    }
  | {
      readonly type: "account-pause-ended";
      readonly run: SystemBootstrapRunTag;
    }
  | { readonly type: "contacts-persisted"; readonly run: SystemBootstrapRunTag }
  | { readonly type: "wake-consumed"; readonly run: SystemBootstrapRunTag }
  | {
      readonly type: "run-failed";
      readonly run: SystemBootstrapRunTag;
      readonly error: unknown;
    }
  /**
   * The run finished after a newer input replaced the one it started from.
   * The newer input's own event drives the next state; when there is no newer
   * input to run (`inputMissing`), nothing else would leave `running`.
   */
  | {
      readonly type: "run-superseded";
      readonly run: SystemBootstrapRunTag;
      readonly inputMissing: boolean;
    };

const SYSTEM_BOOTSTRAP_IDLE: SystemBootstrapState = { status: "idle" };

export function initialSystemBootstrapState(
  enabled: boolean,
): SystemBootstrapState {
  return enabled
    ? { attempt: null, hasCompleted: false, status: "waiting" }
    : SYSTEM_BOOTSTRAP_IDLE;
}

export function hasSystemBootstrapCompleted(
  state: SystemBootstrapState,
): boolean {
  switch (state.status) {
    case "idle":
      return false;
    case "ready":
      return true;
    case "waiting":
    case "running":
    case "error":
    case "awaiting-account":
      return state.hasCompleted;
    default:
      return assertNever(state);
  }
}

function toProtoStatus(state: SystemBootstrapState): CoreSystemBootstrapStatus {
  switch (state.status) {
    case "idle":
      return CoreSystemBootstrapStatus.IDLE;
    case "waiting":
      return CoreSystemBootstrapStatus.WAITING;
    case "running":
      return CoreSystemBootstrapStatus.RUNNING;
    case "ready":
      return CoreSystemBootstrapStatus.READY;
    case "error":
      return CoreSystemBootstrapStatus.ERROR;
    case "awaiting-account":
      return CoreSystemBootstrapStatus.AWAITING_ACCOUNT;
  }
}

function toProtoEvent(event: SystemBootstrapEvent): SystemBootstrapEventKind {
  switch (event.type) {
    case "disable":
      return SystemBootstrapEventKind.DISABLE;
    case "input-missing":
      return SystemBootstrapEventKind.INPUT_MISSING;
    case "target-complete":
      return SystemBootstrapEventKind.TARGET_COMPLETE;
    case "run-started":
      return SystemBootstrapEventKind.RUN_STARTED;
    case "run-succeeded":
      return SystemBootstrapEventKind.RUN_SUCCEEDED;
    case "run-incomplete":
      return SystemBootstrapEventKind.RUN_INCOMPLETE;
    case "run-busy":
      return SystemBootstrapEventKind.RUN_BUSY;
    case "busy-pause-ended":
      return SystemBootstrapEventKind.BUSY_PAUSE_ENDED;
    case "contacts-persisted":
      return SystemBootstrapEventKind.CONTACTS_PERSISTED;
    case "wake-consumed":
      return SystemBootstrapEventKind.WAKE_CONSUMED;
    case "run-account-unknown":
      return SystemBootstrapEventKind.RUN_ACCOUNT_UNKNOWN;
    case "account-pause-ended":
      return SystemBootstrapEventKind.ACCOUNT_PAUSE_ENDED;
    case "run-failed":
      return SystemBootstrapEventKind.RUN_FAILED;
    case "run-superseded":
      return SystemBootstrapEventKind.RUN_SUPERSEDED;
    default:
      return assertNever(event);
  }
}

function currentRunTag(
  state: SystemBootstrapState,
): SystemBootstrapRunTag | null {
  if (state.status === "running" || state.status === "awaiting-account") {
    return state.run;
  }
  if (state.status === "waiting") return state.attempt?.run ?? null;
  return null;
}

function buildWaitingAttempt(
  response: {
    readonly busyRetryPending: boolean;
    readonly hasAttempt: boolean;
    readonly hasBusyRetryPending: boolean;
    readonly wakePending: boolean;
  },
  run: SystemBootstrapRunTag | null,
  previous: SystemBootstrapState,
): SystemBootstrapAttempt | null {
  if (!response.hasAttempt) return null;
  if (!run) throw new Error("Missing SystemBootstrapRunTag for waiting state");
  if (response.hasBusyRetryPending) {
    return {
      busyRetryPending: response.busyRetryPending,
      run,
      wakePending: response.wakePending,
    };
  }
  if (
    previous.status === "waiting" &&
    previous.attempt !== null &&
    previous.attempt.busyRetryPending !== undefined &&
    response.wakePending
  ) {
    return {
      ...previous.attempt,
      wakePending: true,
    };
  }
  return { run, wakePending: response.wakePending };
}

function decodeSystemBootstrapState(
  response: {
    readonly busyRetryPending: boolean;
    readonly hasAttempt: boolean;
    readonly hasBusyRetryPending: boolean;
    readonly hasCompleted: boolean;
    readonly status: CoreSystemBootstrapStatus;
    readonly useEventError: boolean;
    readonly useEventRun: boolean;
    readonly wakePending: boolean;
  },
  state: SystemBootstrapState,
  event: SystemBootstrapEvent,
): SystemBootstrapState {
  const run =
    response.useEventRun && "run" in event ? event.run : currentRunTag(state);
  switch (response.status) {
    case CoreSystemBootstrapStatus.IDLE:
      return SYSTEM_BOOTSTRAP_IDLE;
    case CoreSystemBootstrapStatus.READY:
      return { status: "ready" };
    case CoreSystemBootstrapStatus.WAITING:
      return {
        attempt: buildWaitingAttempt(response, run, state),
        hasCompleted: response.hasCompleted,
        status: "waiting",
      };
    case CoreSystemBootstrapStatus.RUNNING:
      if (!run) throw new Error("Missing SystemBootstrapRunTag for running");
      return {
        hasCompleted: response.hasCompleted,
        run,
        status: "running",
        wakePending: response.wakePending,
      };
    case CoreSystemBootstrapStatus.ERROR:
      return {
        error:
          response.useEventError && event.type === "run-failed"
            ? event.error
            : state.status === "error"
              ? state.error
              : undefined,
        hasCompleted: response.hasCompleted,
        status: "error",
      };
    case CoreSystemBootstrapStatus.AWAITING_ACCOUNT:
      if (!run || event.type !== "run-account-unknown") {
        throw new Error("Missing run or pause for awaiting-account");
      }
      return {
        hasCompleted: response.hasCompleted,
        pauseMs: event.pauseMs,
        run,
        status: "awaiting-account",
      };
    default:
      throw new Error(
        `@tearleads/core returned unexpected SystemBootstrapStatus: ${String(response.status)}`,
      );
  }
}

/**
 * Pure transition. Returns the same reference when an event changes nothing,
 * so React bails out of the re-render: the provider re-asserts
 * `target-complete` on every input identity change, and the input is rebuilt
 * on each store snapshot.
 */
export function transitionSystemBootstrap(
  state: SystemBootstrapState,
  event: SystemBootstrapEvent,
): SystemBootstrapState {
  const prevRun = currentRunTag(state);
  const response = getRustRuntimeViewModelClient().transitionSystemBootstrap({
    busyRetryPending:
      state.status === "waiting" && Boolean(state.attempt?.busyRetryPending),
    eventKind: toProtoEvent(event),
    hasAttempt: state.status === "waiting" && state.attempt !== null,
    hasCompleted: hasSystemBootstrapCompleted(state),
    inputMissing: event.type === "run-superseded" ? event.inputMissing : false,
    sameRun: "run" in event && prevRun !== null && prevRun === event.run,
    status: toProtoStatus(state),
    wakePending:
      state.status === "running"
        ? state.wakePending
        : state.status === "waiting"
          ? Boolean(state.attempt?.wakePending)
          : false,
  });
  if (!response.changed) return state;
  return decodeSystemBootstrapState(response, state, event);
}

function assertNever(value: never): never {
  throw new Error(`Unhandled system bootstrap value: ${JSON.stringify(value)}`);
}
