import { getRustRuntimeViewModelClient } from "@tearleads/app-domain/utils/rustViewModels";
import {
  AppRuntimeEventKind,
  CoreAppRuntimeEffect,
  CoreAppRuntimeStatus,
} from "@tearleads/core";

export type AppRuntimeEffect =
  | "none"
  | "open_engine"
  | "close_engine"
  | "restore_session"
  | "bootstrap_system";

export type AppRuntimeState =
  | { readonly generation: number; readonly status: "locked" }
  | { readonly generation: number; readonly status: "keyless" }
  | { readonly generation: number; readonly status: "opening_engine" }
  | { readonly generation: number; readonly status: "restoring_session" }
  | { readonly generation: number; readonly status: "bootstrapping" }
  | { readonly generation: number; readonly status: "ready" }
  | {
      readonly error: string;
      readonly generation: number;
      readonly status: "error";
    };

export type AppRuntimeEvent =
  | { readonly type: "lock" }
  | { readonly hasIdentity: boolean; readonly type: "unlock" }
  | { readonly type: "identity-selected" }
  | { readonly type: "identity-switched" }
  | { readonly type: "identity-cleared" }
  | { readonly generation: number; readonly type: "engine-opened" }
  | {
      readonly error: string;
      readonly generation: number;
      readonly type: "engine-open-failed";
    }
  | { readonly generation: number; readonly type: "session-restored" }
  | {
      readonly error: string;
      readonly generation: number;
      readonly type: "session-restore-failed";
    }
  | { readonly generation: number; readonly type: "bootstrap-completed" }
  | {
      readonly error: string;
      readonly generation: number;
      readonly type: "bootstrap-failed";
    }
  | { readonly hasIdentity: boolean; readonly type: "retry" };

export interface AppRuntimeTransition {
  readonly changed: boolean;
  readonly effect: AppRuntimeEffect;
  readonly state: AppRuntimeState;
}

export function initialAppRuntimeState(locked: boolean): AppRuntimeState {
  return locked
    ? { generation: 0, status: "locked" }
    : { generation: 0, status: "keyless" };
}

function toProtoStatus(state: AppRuntimeState): CoreAppRuntimeStatus {
  switch (state.status) {
    case "locked":
      return CoreAppRuntimeStatus.LOCKED;
    case "keyless":
      return CoreAppRuntimeStatus.KEYLESS;
    case "opening_engine":
      return CoreAppRuntimeStatus.OPENING_ENGINE;
    case "restoring_session":
      return CoreAppRuntimeStatus.RESTORING_SESSION;
    case "bootstrapping":
      return CoreAppRuntimeStatus.BOOTSTRAPPING;
    case "ready":
      return CoreAppRuntimeStatus.READY;
    case "error":
      return CoreAppRuntimeStatus.ERROR;
    default:
      return assertNever(state);
  }
}

function toProtoEvent(event: AppRuntimeEvent): AppRuntimeEventKind {
  switch (event.type) {
    case "lock":
      return AppRuntimeEventKind.LOCK;
    case "unlock":
      return AppRuntimeEventKind.UNLOCK;
    case "identity-selected":
      return AppRuntimeEventKind.IDENTITY_SELECTED;
    case "identity-switched":
      return AppRuntimeEventKind.IDENTITY_SWITCHED;
    case "identity-cleared":
      return AppRuntimeEventKind.IDENTITY_CLEARED;
    case "engine-opened":
      return AppRuntimeEventKind.ENGINE_OPENED;
    case "engine-open-failed":
      return AppRuntimeEventKind.ENGINE_OPEN_FAILED;
    case "session-restored":
      return AppRuntimeEventKind.SESSION_RESTORED;
    case "session-restore-failed":
      return AppRuntimeEventKind.SESSION_RESTORE_FAILED;
    case "bootstrap-completed":
      return AppRuntimeEventKind.BOOTSTRAP_COMPLETED;
    case "bootstrap-failed":
      return AppRuntimeEventKind.BOOTSTRAP_FAILED;
    case "retry":
      return AppRuntimeEventKind.RETRY;
    default:
      return assertNever(event);
  }
}

function fromProtoEffect(effect: CoreAppRuntimeEffect): AppRuntimeEffect {
  switch (effect) {
    case CoreAppRuntimeEffect.NONE:
      return "none";
    case CoreAppRuntimeEffect.OPEN_ENGINE:
      return "open_engine";
    case CoreAppRuntimeEffect.CLOSE_ENGINE:
      return "close_engine";
    case CoreAppRuntimeEffect.RESTORE_SESSION:
      return "restore_session";
    case CoreAppRuntimeEffect.BOOTSTRAP_SYSTEM:
      return "bootstrap_system";
    default:
      throw new Error(
        `@tearleads/core returned unexpected AppRuntimeEffect: ${String(effect)}`,
      );
  }
}

function decodeAppRuntimeState(
  response: {
    readonly generation: number;
    readonly status: CoreAppRuntimeStatus;
    readonly useEventError: boolean;
  },
  previous: AppRuntimeState,
  event: AppRuntimeEvent,
): AppRuntimeState {
  const { generation } = response;
  switch (response.status) {
    case CoreAppRuntimeStatus.LOCKED:
      return { generation, status: "locked" };
    case CoreAppRuntimeStatus.KEYLESS:
      return { generation, status: "keyless" };
    case CoreAppRuntimeStatus.OPENING_ENGINE:
      return { generation, status: "opening_engine" };
    case CoreAppRuntimeStatus.RESTORING_SESSION:
      return { generation, status: "restoring_session" };
    case CoreAppRuntimeStatus.BOOTSTRAPPING:
      return { generation, status: "bootstrapping" };
    case CoreAppRuntimeStatus.READY:
      return { generation, status: "ready" };
    case CoreAppRuntimeStatus.ERROR: {
      const error =
        response.useEventError && "error" in event
          ? event.error
          : previous.status === "error"
            ? previous.error
            : "Unknown app runtime error";
      return { error, generation, status: "error" };
    }
    default:
      throw new Error(
        `@tearleads/core returned unexpected AppRuntimeStatus: ${String(response.status)}`,
      );
  }
}

/**
 * Pure transition backed by `tearleads-viewmodels` (`transition_app_runtime`).
 * Returns the original state reference unchanged when an event is ignored.
 */
export function transitionAppRuntimeState(
  state: AppRuntimeState,
  event: AppRuntimeEvent,
): AppRuntimeTransition {
  const response = getRustRuntimeViewModelClient().transitionAppRuntime({
    eventGeneration: "generation" in event ? event.generation : 0,
    eventKind: toProtoEvent(event),
    generation: state.generation,
    hasIdentity: "hasIdentity" in event ? event.hasIdentity : false,
    status: toProtoStatus(state),
  });
  const effect = fromProtoEffect(response.effect);
  if (!response.changed) {
    return { changed: false, effect, state };
  }
  return {
    changed: true,
    effect,
    state: decodeAppRuntimeState(response, state, event),
  };
}

function assertNever(value: never): never {
  throw new Error(`Unhandled app runtime value: ${JSON.stringify(value)}`);
}
