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

/**
 * Pure transition for bounded deferred-enrollment retries.
 *
 * Every timer and in-flight retry carries a monotonic `requestId`, so a late
 * completion from a superseded scope can neither cancel the active scope's
 * timer nor consume its retry budget, and calling `schedule()` while a retry
 * for the same scope is already waiting or running is a no-op.
 */
function applySchedule(
  state: Exclude<DeferredEnrollmentRetryState, { status: "disposed" }>,
  event: Extract<DeferredEnrollmentRetryEvent, { type: "schedule" }>,
): DeferredEnrollmentRetryState {
  if (event.maxAttempts <= 0) return state;
  if (
    (state.status === "waiting" || state.status === "retrying") &&
    state.scopeKey === event.scopeKey
  ) {
    return state;
  }
  return {
    attempt: 1,
    requestId: event.nextRequestId,
    scopeKey: event.scopeKey,
    status: "waiting",
  };
}

export function transitionDeferredEnrollmentRetry(
  state: DeferredEnrollmentRetryState,
  event: DeferredEnrollmentRetryEvent,
): DeferredEnrollmentRetryState {
  if (state.status === "disposed") return state;
  if (event.type === "dispose") return { status: "disposed" };
  if (event.type === "reset") {
    return state.status === "idle" ? state : { status: "idle" };
  }
  if (event.type === "schedule") return applySchedule(state, event);
  if (event.type === "timer_fired") {
    return state.status === "waiting" && state.requestId === event.requestId
      ? { ...state, status: "retrying" }
      : state;
  }
  if (state.status !== "retrying" || state.requestId !== event.requestId) {
    return state;
  }
  return event.retryAgain && state.attempt < event.maxAttempts
    ? {
        attempt: state.attempt + 1,
        requestId: event.nextRequestId,
        scopeKey: state.scopeKey,
        status: "waiting",
      }
    : { status: "idle" };
}
