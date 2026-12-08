import { getRustRuntimeViewModelClient } from "@tearleads/app-domain/utils/rustViewModels";
import {
  ReconciliationPassEventKind,
  ReconciliationPassStatus,
} from "@tearleads/core";
import {
  isSameOrganizationReadModelScope,
  type OrganizationReadModelScope,
} from "./organizationReadModelScope";

/**
 * One organization's reconciliation pass owner, backed by `tearleads-viewmodels`.
 *
 * | state    | requested                 | iterationStarted | readStarted (same iteration) | scopeOvertaken (same iteration) |
 * | -------- | ------------------------- | ---------------- | ---------------------------- | ------------------------------- |
 * | queued   | merge flags; adopt scope  | checking (1)     | ignored                      | ignored                         |
 * | checking | merge flags               | checking (n + 1) | reading                      | owe a follow-up if scope exists |
 * | reading  | merge flags               | checking (n + 1) | ignored                      | owe a follow-up if scope exists |
 *
 * `demanded` owes an unconditional follow-up; `requiresSdkBarrier` makes the
 * next read wait behind SDK reconciliation already in flight. Entering
 * `checking` consumes the demand bit into `owesRead`; entering `reading`
 * consumes the barrier into `useSdkBarrier`. Completions of async work carry
 * the iteration that started them, so a stale completion cannot move a newer
 * iteration.
 */
export type ReconciliationPassState =
  | {
      readonly status: "queued";
      readonly demanded: boolean;
      readonly requiresSdkBarrier: boolean;
      readonly scope: OrganizationReadModelScope;
    }
  | {
      readonly status: "checking";
      readonly demanded: boolean;
      readonly iteration: number;
      readonly owesRead: boolean;
      readonly requiresSdkBarrier: boolean;
      readonly scope: OrganizationReadModelScope;
    }
  | {
      readonly status: "reading";
      readonly demanded: boolean;
      readonly iteration: number;
      readonly requiresSdkBarrier: boolean;
      readonly scope: OrganizationReadModelScope;
      readonly useSdkBarrier: boolean;
    };

export type ReconciliationPassEvent =
  | {
      readonly type: "requested";
      readonly demanded: boolean;
      readonly requiresSdkBarrier: boolean;
      readonly scope: OrganizationReadModelScope;
    }
  | {
      readonly type: "iterationStarted";
      readonly scope: OrganizationReadModelScope;
    }
  | { readonly type: "readStarted"; readonly iteration: number }
  | {
      readonly type: "scopeOvertaken";
      readonly currentScopeExists: boolean;
      readonly iteration: number;
    };

export function initialReconciliationPass(request: {
  readonly demanded: boolean;
  readonly requiresSdkBarrier: boolean;
  readonly scope: OrganizationReadModelScope;
}): ReconciliationPassState {
  return { status: "queued", ...request };
}

function toProtoStatus(
  state: ReconciliationPassState,
): ReconciliationPassStatus {
  switch (state.status) {
    case "queued":
      return ReconciliationPassStatus.QUEUED;
    case "checking":
      return ReconciliationPassStatus.CHECKING;
    case "reading":
      return ReconciliationPassStatus.READING;
  }
}

function toProtoEvent(
  event: ReconciliationPassEvent,
): ReconciliationPassEventKind {
  switch (event.type) {
    case "requested":
      return ReconciliationPassEventKind.REQUESTED;
    case "iterationStarted":
      return ReconciliationPassEventKind.ITERATION_STARTED;
    case "readStarted":
      return ReconciliationPassEventKind.READ_STARTED;
    case "scopeOvertaken":
      return ReconciliationPassEventKind.SCOPE_OVERTAKEN;
    default: {
      const unhandled: never = event;
      return unhandled;
    }
  }
}

export function transitionReconciliationPass(
  state: ReconciliationPassState,
  event: ReconciliationPassEvent,
): ReconciliationPassState {
  const sameScope =
    event.type === "requested"
      ? isSameOrganizationReadModelScope(state.scope, event.scope)
      : false;
  const response = getRustRuntimeViewModelClient().transitionReconciliationPass(
    {
      currentIteration: state.status === "queued" ? 0 : state.iteration,
      currentScopeExists:
        event.type === "scopeOvertaken" ? event.currentScopeExists : false,
      demanded: state.demanded,
      eventDemanded: event.type === "requested" ? event.demanded : false,
      eventIteration:
        event.type === "readStarted" || event.type === "scopeOvertaken"
          ? event.iteration
          : 0,
      eventKind: toProtoEvent(event),
      eventRequiresSdkBarrier:
        event.type === "requested" ? event.requiresSdkBarrier : false,
      owesRead: state.status === "checking" ? state.owesRead : false,
      requiresSdkBarrier: state.requiresSdkBarrier,
      sameScope,
      status: toProtoStatus(state),
      useSdkBarrier: state.status === "reading" ? state.useSdkBarrier : false,
    },
  );
  if (!response.changed) return state;
  const scope =
    response.useEventScope &&
    (event.type === "requested" || event.type === "iterationStarted")
      ? event.scope
      : state.scope;
  switch (response.status) {
    case ReconciliationPassStatus.QUEUED:
      return {
        demanded: response.demanded,
        requiresSdkBarrier: response.requiresSdkBarrier,
        scope,
        status: "queued",
      };
    case ReconciliationPassStatus.CHECKING:
      return {
        demanded: response.demanded,
        iteration: response.iteration,
        owesRead: response.owesRead,
        requiresSdkBarrier: response.requiresSdkBarrier,
        scope,
        status: "checking",
      };
    case ReconciliationPassStatus.READING:
      return {
        demanded: response.demanded,
        iteration: response.iteration,
        requiresSdkBarrier: response.requiresSdkBarrier,
        scope,
        status: "reading",
        useSdkBarrier: response.useSdkBarrier,
      };
    default:
      throw new Error(
        `@tearleads/core returned unexpected ReconciliationPassStatus: ${String(response.status)}`,
      );
  }
}
