import { KeyingVerificationError } from "@tearleads/crypto";
import { classifyDatabaseFailure } from "../../data/sqlite/availability/databaseBusyRetry";
import { isEngineLostError } from "../../sqlite/engine-worker/engineLostError";
import {
  EngineRemoteWorkflowError,
  isEngineSyncHttpBusyError,
  WorkflowNotStartedError,
} from "../engineRemoteWorkflowError";

export const DEFAULT_DEFERRED_ENROLLMENT_RETRY_DELAYS_MS = [
  5_000, 15_000, 30_000,
] as const;

export type EngineEnrollmentRetryState =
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
      readonly onlineRequested: boolean;
      readonly requestId: number;
      readonly scopeKey: string;
    }
  | {
      readonly status: "awaitingOnline";
      readonly scopeKey: string;
    }
  | { readonly status: "disposed" };

export type EngineEnrollmentRetryEvent =
  | {
      readonly maxAttempts: number;
      readonly nextRequestId: number;
      readonly online: boolean;
      readonly scopeKey: string;
      readonly type: "schedule";
    }
  | {
      readonly maxAttempts: number;
      readonly nextRequestId: number;
      readonly scopeKey: string;
      readonly type: "network_online";
    }
  | { readonly type: "network_offline" }
  | { readonly requestId: number; readonly type: "timer_fired" }
  | {
      readonly maxAttempts: number;
      readonly nextRequestId: number;
      readonly online: boolean;
      readonly requestId: number;
      readonly retryAgain: boolean;
      readonly type: "retry_settled";
    }
  | { readonly type: "reset" }
  | { readonly type: "dispose" };

export const INITIAL_ENGINE_ENROLLMENT_RETRY_STATE: EngineEnrollmentRetryState =
  { status: "idle" };

const PERMANENT_ENROLLMENT_ERROR_CODES = new Set<string>([
  "account_suspended",
  "device_removed",
  "false_group_policy",
  "organization_two_factor_required",
  "two_factor_invalid",
  "two_factor_locked",
  "two_factor_required",
]);

const RETRYABLE_WORKFLOW_ERROR_CODES = new Set<string>([
  "engine_replaced_outcome_unknown",
  "logout_cancelled_outcome_unknown",
  "replay_diverged",
  "replay_diverged_outcome_unknown",
]);

const TRANSIENT_ENGINE_ERROR_PREFIXES = [
  "network request failed:",
  "port unavailable:",
  "storage busy:",
] as const;

function isRetryableHttpStatus(
  status: number,
  errorCode: string | null,
): boolean {
  if (status === 408 || status === 429) return true;
  if (status >= 500 && status <= 599) return true;
  return status === 409 && errorCode === "user_device_state_conflict";
}

function isRetryableWorkflowError(error: EngineRemoteWorkflowError): boolean {
  if (
    error.errorCode !== null &&
    PERMANENT_ENROLLMENT_ERROR_CODES.has(error.errorCode)
  ) {
    return false;
  }
  if (error.status !== null) {
    return isRetryableHttpStatus(error.status, error.errorCode);
  }
  if (
    error.errorCode !== null &&
    RETRYABLE_WORKFLOW_ERROR_CODES.has(error.errorCode)
  ) {
    return true;
  }
  const lower = error.message.toLowerCase();
  return TRANSIENT_ENGINE_ERROR_PREFIXES.some((prefix) =>
    lower.startsWith(prefix),
  );
}

/**
 * Whether an enrollment failure is transient and safe to retry later in the
 * same session. Permanent refusals (4xx other than 408/429 and device-state
 * 409 conflicts, removed devices, keying/crypto/protocol refusals) fail closed
 * and return `false`.
 */
export function isRetryableEnrollmentError(error: unknown): boolean {
  if (error instanceof KeyingVerificationError) return false;
  if (
    error instanceof WorkflowNotStartedError ||
    isEngineLostError(error) ||
    isEngineSyncHttpBusyError(error)
  ) {
    return true;
  }
  if (error instanceof EngineRemoteWorkflowError) {
    return isRetryableWorkflowError(error);
  }
  const dbFailure = classifyDatabaseFailure(error);
  return dbFailure === "busy" || dbFailure === "unavailable";
}

function transitionSchedule(
  state: EngineEnrollmentRetryState,
  event: Extract<EngineEnrollmentRetryEvent, { readonly type: "schedule" }>,
): EngineEnrollmentRetryState {
  if (
    (state.status === "waiting" || state.status === "retrying") &&
    state.scopeKey === event.scopeKey
  ) {
    return state;
  }
  if (!event.online || event.maxAttempts <= 0) {
    return { scopeKey: event.scopeKey, status: "awaitingOnline" };
  }
  return {
    attempt: 1,
    requestId: event.nextRequestId,
    scopeKey: event.scopeKey,
    status: "waiting",
  };
}

function transitionNetworkOnline(
  state: EngineEnrollmentRetryState,
  event: Extract<
    EngineEnrollmentRetryEvent,
    { readonly type: "network_online" }
  >,
): EngineEnrollmentRetryState {
  if (
    (state.status === "awaitingOnline" || state.status === "waiting") &&
    state.scopeKey === event.scopeKey
  ) {
    return {
      attempt: 0,
      onlineRequested: false,
      requestId: event.nextRequestId,
      scopeKey: event.scopeKey,
      status: "retrying",
    };
  }
  if (state.status === "retrying" && state.scopeKey === event.scopeKey) {
    return state.onlineRequested ? state : { ...state, onlineRequested: true };
  }
  return state;
}

function transitionRetrySettled(
  state: EngineEnrollmentRetryState,
  event: Extract<
    EngineEnrollmentRetryEvent,
    { readonly type: "retry_settled" }
  >,
): EngineEnrollmentRetryState {
  if (state.status !== "retrying" || state.requestId !== event.requestId) {
    return state;
  }
  if (!event.retryAgain) return { status: "idle" };
  if (!event.online) {
    return { scopeKey: state.scopeKey, status: "awaitingOnline" };
  }
  if (state.onlineRequested) {
    return {
      attempt: 0,
      onlineRequested: false,
      requestId: event.nextRequestId,
      scopeKey: state.scopeKey,
      status: "retrying",
    };
  }
  const nextAttempt = state.attempt + 1;
  if (nextAttempt > event.maxAttempts) {
    return { scopeKey: state.scopeKey, status: "awaitingOnline" };
  }
  return {
    attempt: nextAttempt,
    requestId: event.nextRequestId,
    scopeKey: state.scopeKey,
    status: "waiting",
  };
}

/**
 * Pure transition for bounded deferred device-enrollment retries within a
 * session. Deduplicates concurrent schedules for the active scope, ignores
 * stale timer/settlement completions, pauses timers while offline, and retries
 * immediately when connectivity returns.
 */
export function transitionEngineEnrollmentRetry(
  state: EngineEnrollmentRetryState,
  event: EngineEnrollmentRetryEvent,
): EngineEnrollmentRetryState {
  if (state.status === "disposed") return state;
  switch (event.type) {
    case "dispose":
      return { status: "disposed" };
    case "reset":
      return state.status === "idle" ? state : { status: "idle" };
    case "schedule":
      return transitionSchedule(state, event);
    case "network_offline":
      return state.status === "waiting"
        ? { scopeKey: state.scopeKey, status: "awaitingOnline" }
        : state;
    case "network_online":
      return transitionNetworkOnline(state, event);
    case "timer_fired":
      return state.status === "waiting" && state.requestId === event.requestId
        ? {
            attempt: state.attempt,
            onlineRequested: false,
            requestId: state.requestId,
            scopeKey: state.scopeKey,
            status: "retrying",
          }
        : state;
    case "retry_settled":
      return transitionRetrySettled(state, event);
  }
}
