import {
  DeferredEnrollmentRetryEventKind,
  DeferredEnrollmentRetryStatus,
} from "@tearleads/core";
import { getRustSubsystemsClient } from "../../data/shared/rustClient";

export type DeferredEnrollmentRetryState =
  | { readonly status: "idle" }
  | {
      readonly status: "waiting";
      readonly attempt: number;
      readonly requestId: number;
      readonly scopeKey: string;
    }
  | {
      readonly status: "retrying";
      readonly attempt: number;
      readonly requestId: number;
      readonly scopeKey: string;
    }
  | { readonly status: "disposed" };

export type DeferredEnrollmentRetryEvent =
  | {
      readonly type: "schedule";
      readonly maxAttempts: number;
      readonly nextRequestId: number;
      readonly scopeKey: string;
    }
  | { readonly type: "timer_fired"; readonly requestId: number }
  | {
      readonly type: "retry_settled";
      readonly maxAttempts: number;
      readonly nextRequestId: number;
      readonly requestId: number;
      readonly retryAgain: boolean;
    }
  | { readonly type: "reset" }
  | { readonly type: "dispose" };

export function initialDeferredEnrollmentRetryState(): DeferredEnrollmentRetryState {
  return { status: "idle" };
}

function toProtoStatus(
  state: DeferredEnrollmentRetryState,
): DeferredEnrollmentRetryStatus {
  switch (state.status) {
    case "idle":
      return DeferredEnrollmentRetryStatus.IDLE;
    case "waiting":
      return DeferredEnrollmentRetryStatus.WAITING;
    case "retrying":
      return DeferredEnrollmentRetryStatus.RETRYING;
    case "disposed":
      return DeferredEnrollmentRetryStatus.DISPOSED;
  }
}

function toProtoEvent(
  event: DeferredEnrollmentRetryEvent,
): DeferredEnrollmentRetryEventKind {
  switch (event.type) {
    case "schedule":
      return DeferredEnrollmentRetryEventKind.SCHEDULE;
    case "timer_fired":
      return DeferredEnrollmentRetryEventKind.TIMER_FIRED;
    case "retry_settled":
      return DeferredEnrollmentRetryEventKind.RETRY_SETTLED;
    case "reset":
      return DeferredEnrollmentRetryEventKind.RESET;
    case "dispose":
      return DeferredEnrollmentRetryEventKind.DISPOSE;
  }
}

/**
 * Pure transition for bounded deferred-enrollment retries (`tearleads-client`).
 */
export function transitionDeferredEnrollmentRetry(
  state: DeferredEnrollmentRetryState,
  event: DeferredEnrollmentRetryEvent,
): DeferredEnrollmentRetryState {
  const active = state.status === "waiting" || state.status === "retrying";
  const response = getRustSubsystemsClient().transitionDeferredEnrollmentRetry({
    currentAttempt: active ? state.attempt : 0,
    currentRequestId: active ? state.requestId : 0,
    currentScopeKey: active ? state.scopeKey : "",
    eventKind: toProtoEvent(event),
    eventRequestId:
      event.type === "timer_fired" || event.type === "retry_settled"
        ? event.requestId
        : 0,
    eventScopeKey: event.type === "schedule" ? event.scopeKey : "",
    maxAttempts:
      event.type === "schedule" || event.type === "retry_settled"
        ? Math.trunc(event.maxAttempts)
        : 0,
    nextRequestId:
      event.type === "schedule" || event.type === "retry_settled"
        ? event.nextRequestId
        : 0,
    retryAgain: event.type === "retry_settled" ? event.retryAgain : false,
    status: toProtoStatus(state),
  });
  if (!response.changed) return state;
  switch (response.status) {
    case DeferredEnrollmentRetryStatus.IDLE:
      return { status: "idle" };
    case DeferredEnrollmentRetryStatus.DISPOSED:
      return { status: "disposed" };
    case DeferredEnrollmentRetryStatus.WAITING:
      return {
        attempt: response.attempt,
        requestId: response.requestId,
        scopeKey: response.scopeKey,
        status: "waiting",
      };
    case DeferredEnrollmentRetryStatus.RETRYING:
      return {
        attempt: response.attempt,
        requestId: response.requestId,
        scopeKey: response.scopeKey,
        status: "retrying",
      };
    default:
      throw new Error(
        `@tearleads/core returned unexpected DeferredEnrollmentRetryStatus: ${String(response.status)}`,
      );
  }
}
