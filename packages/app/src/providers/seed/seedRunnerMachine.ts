import { getRustRuntimeViewModelClient } from "@tearleads/app-domain/utils/rustViewModels";
import {
  CoreSeedActionKind,
  SeedRunnerEventKind,
  SeedRunnerStatus,
} from "@tearleads/core";

export type SeedActionKind =
  | "continuity"
  | "disaster-recovery"
  | "sync-refusals";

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

function toProtoKind(kind: SeedActionKind): CoreSeedActionKind {
  switch (kind) {
    case "continuity":
      return CoreSeedActionKind.CONTINUITY;
    case "disaster-recovery":
      return CoreSeedActionKind.DISASTER_RECOVERY;
    case "sync-refusals":
      return CoreSeedActionKind.SYNC_REFUSALS;
  }
}

function fromProtoKind(kind: CoreSeedActionKind): SeedActionKind {
  if (kind === CoreSeedActionKind.CONTINUITY) return "continuity";
  if (kind === CoreSeedActionKind.SYNC_REFUSALS) return "sync-refusals";
  if (kind === CoreSeedActionKind.DISASTER_RECOVERY) return "disaster-recovery";
  throw new Error(
    `@tearleads/core returned unexpected SeedActionKind: ${String(kind)}`,
  );
}

function toProtoStatus(state: SeedRunnerState): SeedRunnerStatus {
  switch (state.status) {
    case "idle":
      return SeedRunnerStatus.IDLE;
    case "running":
      return SeedRunnerStatus.RUNNING;
    case "cancelling":
      return SeedRunnerStatus.CANCELLING;
    case "settling":
      return SeedRunnerStatus.SETTLING;
    case "completed":
      return SeedRunnerStatus.COMPLETED;
    case "cancelled":
      return SeedRunnerStatus.CANCELLED;
    case "failed":
      return SeedRunnerStatus.FAILED;
  }
}

function toProtoEvent(event: SeedRunnerEvent): SeedRunnerEventKind {
  switch (event.type) {
    case "start":
      return SeedRunnerEventKind.START;
    case "progress":
      return SeedRunnerEventKind.PROGRESS;
    case "cancel":
      return SeedRunnerEventKind.CANCEL;
    case "identity-changed":
      return SeedRunnerEventKind.IDENTITY_CHANGED;
    case "complete":
      return SeedRunnerEventKind.COMPLETE;
    case "cancelled":
      return SeedRunnerEventKind.CANCELLED;
    case "fail":
      return SeedRunnerEventKind.FAIL;
    case "reset":
      return SeedRunnerEventKind.RESET;
  }
}

function encodeCurrentState(state: SeedRunnerState) {
  const isActive = state.status === "running" || state.status === "cancelling";
  return {
    currentCompleted: isActive ? state.completed : undefined,
    currentDetails: state.status === "completed" ? [...state.details] : [],
    currentError: state.status === "failed" ? state.error : "",
    currentKind:
      "kind" in state
        ? toProtoKind(state.kind)
        : CoreSeedActionKind.UNSPECIFIED,
    currentRunId: "runId" in state ? state.runId : 0,
    currentStep: isActive ? state.step : "",
    currentSummary:
      state.status === "completed" || state.status === "cancelled"
        ? state.summary
        : "",
    currentTotal: isActive ? state.total : undefined,
    status: toProtoStatus(state),
  };
}

function encodeEventPayload(event: SeedRunnerEvent) {
  return {
    eventActionKind:
      event.type === "start"
        ? toProtoKind(event.kind)
        : CoreSeedActionKind.UNSPECIFIED,
    eventCompleted: event.type === "progress" ? event.completed : undefined,
    eventDetails: event.type === "complete" ? [...event.details] : [],
    eventError: event.type === "fail" ? event.error : "",
    eventKind: toProtoEvent(event),
    eventRunId: "runId" in event ? event.runId : 0,
    eventStep:
      event.type === "start" || event.type === "progress" ? event.step : "",
    eventSummary:
      event.type === "complete" || event.type === "cancelled"
        ? event.summary
        : "",
    eventTotal: event.type === "progress" ? event.total : undefined,
  };
}

function decodeSeedRunnerState(response: {
  readonly completed?: number | undefined;
  readonly details: readonly string[];
  readonly error: string;
  readonly kind: CoreSeedActionKind;
  readonly runId: number;
  readonly status: SeedRunnerStatus;
  readonly step: string;
  readonly summary: string;
  readonly total?: number | undefined;
}): SeedRunnerState {
  switch (response.status) {
    case SeedRunnerStatus.IDLE:
      return INITIAL_SEED_RUNNER_STATE;
    case SeedRunnerStatus.RUNNING:
      return {
        completed: response.completed,
        kind: fromProtoKind(response.kind),
        runId: response.runId,
        status: "running",
        step: response.step,
        total: response.total,
      };
    case SeedRunnerStatus.CANCELLING:
      return {
        completed: response.completed,
        kind: fromProtoKind(response.kind),
        runId: response.runId,
        status: "cancelling",
        step: response.step,
        total: response.total,
      };
    case SeedRunnerStatus.SETTLING:
      return { runId: response.runId, status: "settling" };
    case SeedRunnerStatus.COMPLETED:
      return {
        details: [...response.details],
        kind: fromProtoKind(response.kind),
        status: "completed",
        summary: response.summary,
      };
    case SeedRunnerStatus.CANCELLED:
      return {
        kind: fromProtoKind(response.kind),
        status: "cancelled",
        summary: response.summary,
      };
    case SeedRunnerStatus.FAILED:
      return {
        error: response.error,
        kind: fromProtoKind(response.kind),
        status: "failed",
      };
    default:
      throw new Error(
        `@tearleads/core returned unexpected SeedRunnerStatus: ${String(response.status)}`,
      );
  }
}

/**
 * Pure state machine driving manual browser seeding runs, backed by
 * `tearleads-viewmodels`. Every async event carries `runId` so stale callbacks
 * from cancelled or superseded runs are ignored.
 */
export function transitionSeedRunner(
  state: SeedRunnerState,
  event: SeedRunnerEvent,
): SeedRunnerState {
  const response = getRustRuntimeViewModelClient().transitionSeedRunner({
    ...encodeCurrentState(state),
    ...encodeEventPayload(event),
  });
  if (!response.changed) return state;
  return decodeSeedRunnerState(response);
}
