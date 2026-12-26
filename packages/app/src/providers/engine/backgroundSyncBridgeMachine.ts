export const DEFAULT_CLEAR_RETRY_BASE_DELAY_MS = 2_000;
const MAX_CLEAR_RETRY_DELAY_MS = 30_000;

/**
 * Explicit lifecycle state machine for synchronizing sealed background sync
 * profiles with the native host controller.
 */
export type BackgroundSyncBridgeState =
  | { readonly generation: number; readonly status: "idle" }
  | {
      readonly generation: number;
      readonly publishKey: string;
      readonly status: "publishing";
    }
  | {
      readonly generation: number;
      readonly publishKey: string;
      readonly status: "published";
    }
  | {
      readonly generation: number;
      readonly retryAttempt: number;
      readonly status: "clearing";
    }
  | { readonly generation: number; readonly status: "cleared" }
  | {
      readonly generation: number;
      readonly retryAttempt: number;
      readonly status: "clear-failed";
    };

export type BackgroundSyncBridgeEvent =
  | { readonly force: boolean; readonly type: "request-clear" }
  | { readonly generation: number; readonly type: "clear-succeeded" }
  | {
      readonly baseRetryDelayMs: number;
      readonly generation: number;
      readonly type: "clear-failed";
    }
  | { readonly generation: number; readonly type: "clear-retry-due" }
  | { readonly publishKey: string; readonly type: "request-publish" }
  | {
      readonly generation: number;
      readonly publishKey: string;
      readonly type: "publish-succeeded";
    }
  | { readonly generation: number; readonly type: "publish-failed" };

export type BackgroundSyncBridgeEffect =
  | { readonly generation: number; readonly type: "clear" }
  | {
      readonly delayMs: number;
      readonly generation: number;
      readonly type: "schedule-clear-retry";
    }
  | {
      readonly generation: number;
      readonly publishKey: string;
      readonly type: "publish";
    };

export interface BackgroundSyncBridgeTransition {
  readonly effects: ReadonlyArray<BackgroundSyncBridgeEffect>;
  readonly state: BackgroundSyncBridgeState;
}

export const INITIAL_BACKGROUND_SYNC_BRIDGE_STATE: BackgroundSyncBridgeState = {
  generation: 0,
  status: "idle",
};

function clearRetryDelayMs(baseDelayMs: number, attempt: number): number {
  const safeBase =
    Number.isFinite(baseDelayMs) && baseDelayMs >= 0
      ? baseDelayMs
      : DEFAULT_CLEAR_RETRY_BASE_DELAY_MS;
  const shift = Math.min(attempt, 4);
  return Math.min(safeBase * 2 ** shift, MAX_CLEAR_RETRY_DELAY_MS);
}

function noop(
  state: BackgroundSyncBridgeState,
): BackgroundSyncBridgeTransition {
  return { effects: [], state };
}

function transitionRequestClear(
  state: BackgroundSyncBridgeState,
  force: boolean,
): BackgroundSyncBridgeTransition {
  if (!force && (state.status === "cleared" || state.status === "clearing")) {
    return noop(state);
  }
  const nextGen = state.generation + 1;
  return {
    effects: [{ generation: nextGen, type: "clear" }],
    state: { generation: nextGen, retryAttempt: 0, status: "clearing" },
  };
}

function transitionClearFailed(
  state: BackgroundSyncBridgeState,
  event: Extract<BackgroundSyncBridgeEvent, { readonly type: "clear-failed" }>,
): BackgroundSyncBridgeTransition {
  if (state.status !== "clearing" || state.generation !== event.generation) {
    return noop(state);
  }
  const delayMs = clearRetryDelayMs(event.baseRetryDelayMs, state.retryAttempt);
  return {
    effects: [
      { delayMs, generation: state.generation, type: "schedule-clear-retry" },
    ],
    state: {
      generation: state.generation,
      retryAttempt: state.retryAttempt + 1,
      status: "clear-failed",
    },
  };
}

function transitionRequestPublish(
  state: BackgroundSyncBridgeState,
  publishKey: string,
): BackgroundSyncBridgeTransition {
  if (
    (state.status === "published" || state.status === "publishing") &&
    state.publishKey === publishKey
  ) {
    return noop(state);
  }
  const nextGen = state.generation + 1;
  return {
    effects: [{ generation: nextGen, publishKey, type: "publish" }],
    state: { generation: nextGen, publishKey, status: "publishing" },
  };
}

/** Pure transition function for {@link BackgroundSyncBridgeState}. */
export function transitionBackgroundSyncBridgeState(
  state: BackgroundSyncBridgeState,
  event: BackgroundSyncBridgeEvent,
): BackgroundSyncBridgeTransition {
  switch (event.type) {
    case "request-clear":
      return transitionRequestClear(state, event.force);
    case "clear-succeeded":
      return state.status === "clearing" &&
        state.generation === event.generation
        ? {
            effects: [],
            state: { generation: state.generation, status: "cleared" },
          }
        : noop(state);
    case "clear-failed":
      return transitionClearFailed(state, event);
    case "clear-retry-due": {
      if (
        state.status !== "clear-failed" ||
        state.generation !== event.generation
      ) {
        return noop(state);
      }
      const nextGen = state.generation + 1;
      return {
        effects: [{ generation: nextGen, type: "clear" }],
        state: {
          generation: nextGen,
          retryAttempt: state.retryAttempt,
          status: "clearing",
        },
      };
    }
    case "request-publish":
      return transitionRequestPublish(state, event.publishKey);
    case "publish-succeeded":
      return state.status === "publishing" &&
        state.generation === event.generation
        ? {
            effects: [],
            state: {
              generation: state.generation,
              publishKey: event.publishKey,
              status: "published",
            },
          }
        : noop(state);
    case "publish-failed":
      return state.status === "publishing" &&
        state.generation === event.generation
        ? {
            effects: [],
            state: { generation: state.generation, status: "idle" },
          }
        : noop(state);
  }
}
