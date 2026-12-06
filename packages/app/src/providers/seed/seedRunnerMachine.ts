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
      readonly details: readonly string[];
      readonly kind: SeedActionKind;
      readonly reloadRecommended: boolean;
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
  | { readonly type: "cancel" }
  | {
      readonly details: readonly string[];
      readonly reloadRecommended: boolean;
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

function isActiveRun(
  state: SeedRunnerState,
  runId: number,
): state is Extract<SeedRunnerState, { status: "running" | "cancelling" }> {
  return (
    (state.status === "running" || state.status === "cancelling") &&
    state.runId === runId
  );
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
      if (state.status === "running" || state.status === "cancelling") {
        return state;
      }
      return {
        kind: event.kind,
        runId: event.runId,
        status: "running",
        step: event.step,
      };
    case "progress":
      if (!isActiveRun(state, event.runId)) {
        return state;
      }
      return {
        ...state,
        completed: event.completed,
        step: event.step,
        total: event.total,
      };
    case "cancel":
      if (state.status !== "running") {
        return state;
      }
      return {
        ...state,
        status: "cancelling",
      };
    case "complete":
      if (!isActiveRun(state, event.runId)) {
        return state;
      }
      return {
        details: event.details,
        kind: state.kind,
        reloadRecommended: event.reloadRecommended,
        status: "completed",
        summary: event.summary,
      };
    case "cancelled":
      if (!isActiveRun(state, event.runId)) {
        return state;
      }
      return {
        kind: state.kind,
        status: "cancelled",
        summary: event.summary,
      };
    case "fail":
      if (!isActiveRun(state, event.runId)) {
        return state;
      }
      return {
        error: event.error,
        kind: state.kind,
        status: "failed",
      };
    case "reset":
      return INITIAL_SEED_RUNNER_STATE;
  }
}
