export type SeedActionKind = "continuity" | "sync-refusals";

export type SeedRunnerState =
  | { readonly status: "idle" }
  | {
      readonly completed?: number | undefined;
      readonly kind: SeedActionKind;
      readonly runId: number;
      readonly status: "running";
      readonly step: string;
      readonly total?: number | undefined;
    }
  | {
      readonly completed?: number | undefined;
      readonly kind: SeedActionKind;
      readonly runId: number;
      readonly status: "cancelling";
      readonly step: string;
      readonly total?: number | undefined;
    }
  | {
      /** Aborted by an identity change; stays busy until the old run's cleanup settles. */
      readonly runId: number;
      readonly status: "settling";
    }
  | {
      readonly details: readonly string[];
      readonly kind: SeedActionKind;
      readonly status: "completed";
      readonly summary: string;
    }
  | {
      readonly kind: SeedActionKind;
      readonly status: "cancelled";
      readonly summary: string;
    }
  | {
      readonly error: string;
      readonly kind: SeedActionKind;
      readonly status: "failed";
    };

export type SeedRunnerEvent =
  | {
      readonly kind: SeedActionKind;
      readonly runId: number;
      readonly step: string;
      readonly type: "start";
    }
  | {
      readonly completed?: number | undefined;
      readonly runId: number;
      readonly step: string;
      readonly total?: number | undefined;
      readonly type: "progress";
    }
  | { readonly runId: number; readonly type: "cancel" }
  | { readonly type: "identity-changed" }
  | {
      readonly details: readonly string[];
      readonly runId: number;
      readonly summary: string;
      readonly type: "complete";
    }
  | {
      readonly runId: number;
      readonly summary: string;
      readonly type: "cancelled";
    }
  | {
      readonly error: string;
      readonly runId: number;
      readonly type: "fail";
    }
  | { readonly type: "reset" };

export const INITIAL_SEED_RUNNER_STATE: SeedRunnerState = { status: "idle" };

export function isSeedRunnerBusy(
  state: SeedRunnerState,
): state is Extract<
  SeedRunnerState,
  { status: "running" | "cancelling" | "settling" }
> {
  return (
    state.status === "running" ||
    state.status === "cancelling" ||
    state.status === "settling"
  );
}

function isActiveRun(
  state: SeedRunnerState,
  runId: number,
): state is Extract<SeedRunnerState, { status: "running" | "cancelling" }> {
  return (
    (state.status === "running" || state.status === "cancelling") &&
    state.runId === runId
  );
}

function isSettlingRun(state: SeedRunnerState, runId: number): boolean {
  return state.status === "settling" && state.runId === runId;
}

type SeedSettlementEvent = Extract<
  SeedRunnerEvent,
  { type: "complete" | "cancelled" | "fail" }
>;

function transitionSettlement(
  state: SeedRunnerState,
  event: SeedSettlementEvent,
): SeedRunnerState {
  if (isSettlingRun(state, event.runId)) {
    return INITIAL_SEED_RUNNER_STATE;
  }
  if (!isActiveRun(state, event.runId)) {
    return state;
  }
  switch (event.type) {
    case "complete":
      return {
        details: event.details,
        kind: state.kind,
        status: "completed",
        summary: event.summary,
      };
    case "cancelled":
      return {
        kind: state.kind,
        status: "cancelled",
        summary: event.summary,
      };
    case "fail":
      return {
        error: event.error,
        kind: state.kind,
        status: "failed",
      };
  }
}

/**
 * Pure state machine driving manual browser seeding runs. Every async event
 * carries `runId` so stale callbacks from cancelled or superseded runs are
 * ignored.
 */
export function transitionSeedRunner(
  state: SeedRunnerState,
  event: SeedRunnerEvent,
): SeedRunnerState {
  switch (event.type) {
    case "start":
      return isSeedRunnerBusy(state)
        ? state
        : {
            kind: event.kind,
            runId: event.runId,
            status: "running",
            step: event.step,
          };
    case "progress":
      return isActiveRun(state, event.runId)
        ? {
            ...state,
            completed: event.completed,
            step: event.step,
            total: event.total,
          }
        : state;
    case "cancel":
      return state.status === "running" && state.runId === event.runId
        ? { ...state, status: "cancelling" }
        : state;
    case "identity-changed":
      return isSeedRunnerBusy(state)
        ? { runId: state.runId, status: "settling" }
        : INITIAL_SEED_RUNNER_STATE;
    case "complete":
    case "cancelled":
    case "fail":
      return transitionSettlement(state, event);
    case "reset":
      return isSeedRunnerBusy(state) ? state : INITIAL_SEED_RUNNER_STATE;
  }
}
