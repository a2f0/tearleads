import type { EngineClient } from "@tearleads/client-sdk";
import type {
  DatabasePersistenceMode,
  EngineWaitReason,
} from "@tearleads/client-sdk/sqlite";

export interface EngineProviderTarget {
  readonly dbName: string;
  readonly persistence: DatabasePersistenceMode;
  readonly scopeKey: string;
}

export type EngineProviderState =
  | { readonly status: "idle" }
  | {
      readonly requestId: number;
      readonly status: "opening";
      readonly target?: EngineProviderTarget;
      readonly engineWait?: EngineWaitReason;
    }
  | {
      readonly client: EngineClient;
      readonly requestId: number;
      readonly status: "ready";
      readonly target?: EngineProviderTarget;
      readonly engineWait?: EngineWaitReason;
    }
  | {
      readonly requestId: number;
      readonly status: "deleting";
      readonly target?: EngineProviderTarget;
    }
  | {
      readonly error: string;
      readonly requestId: number;
      readonly status: "error";
      readonly target?: EngineProviderTarget;
    };

export type EngineProviderEvent =
  | {
      readonly requestId: number;
      readonly target?: EngineProviderTarget;
      readonly type: "OPEN_STARTED";
    }
  | {
      readonly client: EngineClient;
      readonly requestId: number;
      readonly type: "OPEN_SUCCEEDED";
    }
  | {
      readonly error: string;
      readonly requestId: number;
      readonly type: "OPEN_FAILED";
    }
  | {
      readonly requestId: number;
      readonly reason: EngineWaitReason | null;
      readonly type: "ENGINE_WAIT_CHANGED";
    }
  | {
      readonly requestId: number;
      readonly target?: EngineProviderTarget;
      readonly type: "DELETE_STARTED";
    }
  | {
      readonly requestId: number;
      readonly type: "DELETE_FINISHED";
    }
  | { readonly type: "CLOSED" };

export interface EngineProviderTransition {
  readonly closeClients: ReadonlyArray<EngineClient>;
  readonly state: EngineProviderState;
}

export const INITIAL_ENGINE_PROVIDER_STATE: EngineProviderState = {
  status: "idle",
};

function optionalTarget(
  target: EngineProviderTarget | undefined,
): { readonly target: EngineProviderTarget } | Record<never, never> {
  return target ? { target } : {};
}

function existingTarget(
  state: EngineProviderState,
): EngineProviderTarget | undefined {
  return state.status === "idle" ? undefined : state.target;
}

function readyClients(state: EngineProviderState): ReadonlyArray<EngineClient> {
  return state.status === "ready" ? [state.client] : [];
}

function isMatchingOpening(
  state: EngineProviderState,
  requestId: number,
): state is Extract<EngineProviderState, { readonly status: "opening" }> {
  return state.status === "opening" && state.requestId === requestId;
}

function withEngineWait(
  state: Extract<EngineProviderState, { readonly status: "opening" | "ready" }>,
  reason: EngineWaitReason | null,
): EngineProviderState {
  if (engineProviderWait(state) === reason) {
    return state;
  }
  if (state.status === "opening") {
    return {
      requestId: state.requestId,
      status: "opening",
      ...optionalTarget(state.target),
      ...(reason !== null ? { engineWait: reason } : {}),
    };
  }
  return {
    client: state.client,
    requestId: state.requestId,
    status: "ready",
    ...optionalTarget(state.target),
    ...(reason !== null ? { engineWait: reason } : {}),
  };
}

/** Why the engine does not serve this tab, or `null` while it does. */
export function engineProviderWait(
  state: EngineProviderState,
): EngineWaitReason | null {
  return state.status === "opening" || state.status === "ready"
    ? (state.engineWait ?? null)
    : null;
}

function assertNever(value: never): never {
  throw new Error(`Unhandled engine provider event: ${JSON.stringify(value)}`);
}

/**
 * Pure transition function for {@link EngineProvider}. Tags every async open
 * and delete attempt with a monotonic `requestId` so superseded opens return
 * their stale `EngineClient` in `closeClients` instead of overwriting newer
 * state.
 */
export function transitionEngineProviderState(
  state: EngineProviderState,
  event: EngineProviderEvent,
): EngineProviderTransition {
  switch (event.type) {
    case "OPEN_STARTED":
      return {
        closeClients: readyClients(state),
        state: {
          requestId: event.requestId,
          status: "opening",
          ...optionalTarget(event.target),
        },
      };
    case "OPEN_SUCCEEDED":
      if (!isMatchingOpening(state, event.requestId)) {
        return { closeClients: [event.client], state };
      }
      return {
        closeClients: [],
        state: {
          client: event.client,
          requestId: event.requestId,
          status: "ready",
          ...optionalTarget(state.target),
          ...(state.engineWait ? { engineWait: state.engineWait } : {}),
        },
      };
    case "OPEN_FAILED":
      if (!isMatchingOpening(state, event.requestId)) {
        return { closeClients: [], state };
      }
      return {
        closeClients: [],
        state: {
          error: event.error,
          requestId: event.requestId,
          status: "error",
          ...optionalTarget(state.target),
        },
      };
    case "ENGINE_WAIT_CHANGED":
      if (
        (state.status !== "opening" && state.status !== "ready") ||
        state.requestId !== event.requestId
      ) {
        return { closeClients: [], state };
      }
      return {
        closeClients: [],
        state: withEngineWait(state, event.reason),
      };
    case "DELETE_STARTED":
      return {
        closeClients: [],
        state: {
          requestId: event.requestId,
          status: "deleting",
          ...optionalTarget(event.target ?? existingTarget(state)),
        },
      };
    case "DELETE_FINISHED":
      if (state.status !== "deleting" || state.requestId !== event.requestId) {
        return { closeClients: [], state };
      }
      return { closeClients: [], state: INITIAL_ENGINE_PROVIDER_STATE };
    case "CLOSED":
      return {
        closeClients: readyClients(state),
        state: INITIAL_ENGINE_PROVIDER_STATE,
      };
    default:
      return assertNever(event);
  }
}
