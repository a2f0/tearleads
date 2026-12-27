export const DEFAULT_CLEAR_RETRY_BASE_DELAY_MS = 2_000;
export const MAX_PUBLISH_RETRY_ATTEMPTS = 5;
const MAX_RETRY_DELAY_MS = 30_000;

/**
 * Explicit lifecycle state machine for synchronizing sealed background sync
 * profiles with the native host controller.
 *
 * Clearing always takes precedence over publishing: while a clear is running
 * or retrying, a new `request-publish` is queued as `pendingPublishKey` and
 * only starts after `clear-succeeded`, so a failing publish can never cancel
 * or leave behind a prior identity's sealed credentials.
 */
export type BackgroundSyncBridgeState =
  | { readonly generation: number; readonly status: "idle" }
  | {
      readonly generation: number;
      readonly publishKey: string;
      readonly retryAttempt: number;
      readonly status: "publishing";
    }
  | {
      readonly generation: number;
      readonly publishKey: string;
      readonly status: "published";
    }
  | {
      readonly generation: number;
      readonly publishKey: string;
      readonly retryAttempt: number;
      readonly status: "publish-failed";
    }
  | {
      readonly generation: number;
      readonly publishKey: string;
      readonly status: "publish-exhausted";
    }
  | {
      readonly generation: number;
      readonly pendingPublishKey: string | null;
      readonly retryAttempt: number;
      readonly status: "clearing";
    }
  | { readonly generation: number; readonly status: "cleared" }
  | {
      readonly generation: number;
      readonly pendingPublishKey: string | null;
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
  | { readonly type: "cancel-pending-publish" }
  | {
      readonly generation: number;
      readonly publishKey: string;
      readonly type: "publish-succeeded";
    }
  | {
      readonly baseRetryDelayMs: number;
      readonly generation: number;
      readonly type: "publish-failed";
    }
  | { readonly generation: number; readonly type: "publish-retry-due" }
  | { readonly type: "host-resumed" };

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
    }
  | {
      readonly delayMs: number;
      readonly generation: number;
      readonly type: "schedule-publish-retry";
    };

export interface BackgroundSyncBridgeTransition {
  readonly effects: ReadonlyArray<BackgroundSyncBridgeEffect>;
  readonly state: BackgroundSyncBridgeState;
}

export const INITIAL_BACKGROUND_SYNC_BRIDGE_STATE: BackgroundSyncBridgeState = {
  generation: 0,
  status: "idle",
};

function retryDelayMs(baseDelayMs: number, attempt: number): number {
  const safeBase =
    Number.isFinite(baseDelayMs) && baseDelayMs >= 0
      ? baseDelayMs
      : DEFAULT_CLEAR_RETRY_BASE_DELAY_MS;
  const shift = Math.min(attempt, 4);
  return Math.min(safeBase * 2 ** shift, MAX_RETRY_DELAY_MS);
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
  if (!force) {
    if (state.status === "cleared") return noop(state);
    if (state.status === "clearing" || state.status === "clear-failed") {
      return state.pendingPublishKey === null
        ? noop(state)
        : { effects: [], state: { ...state, pendingPublishKey: null } };
    }
  }
  const nextGen = state.generation + 1;
  return {
    effects: [{ generation: nextGen, type: "clear" }],
    state: {
      generation: nextGen,
      pendingPublishKey: null,
      retryAttempt: 0,
      status: "clearing",
    },
  };
}

function transitionClearSucceeded(
  state: BackgroundSyncBridgeState,
  generation: number,
): BackgroundSyncBridgeTransition {
  if (state.status !== "clearing" || state.generation !== generation) {
    return noop(state);
  }
  if (state.pendingPublishKey !== null) {
    const nextGen = state.generation + 1;
    const publishKey = state.pendingPublishKey;
    return {
      effects: [{ generation: nextGen, publishKey, type: "publish" }],
      state: {
        generation: nextGen,
        publishKey,
        retryAttempt: 0,
        status: "publishing",
      },
    };
  }
  return {
    effects: [],
    state: { generation: state.generation, status: "cleared" },
  };
}

function transitionClearFailed(
  state: BackgroundSyncBridgeState,
  event: Extract<BackgroundSyncBridgeEvent, { readonly type: "clear-failed" }>,
): BackgroundSyncBridgeTransition {
  if (state.status !== "clearing" || state.generation !== event.generation) {
    return noop(state);
  }
  return {
    effects: [
      {
        delayMs: retryDelayMs(event.baseRetryDelayMs, state.retryAttempt),
        generation: state.generation,
        type: "schedule-clear-retry",
      },
    ],
    state: {
      ...state,
      retryAttempt: state.retryAttempt + 1,
      status: "clear-failed",
    },
  };
}

function transitionRequestPublish(
  state: BackgroundSyncBridgeState,
  publishKey: string,
): BackgroundSyncBridgeTransition {
  if (state.status === "clearing" || state.status === "clear-failed") {
    return state.pendingPublishKey === publishKey
      ? noop(state)
      : { effects: [], state: { ...state, pendingPublishKey: publishKey } };
  }
  if (
    (state.status === "published" ||
      state.status === "publishing" ||
      state.status === "publish-failed" ||
      state.status === "publish-exhausted") &&
    state.publishKey === publishKey
  ) {
    return noop(state);
  }
  const nextGen = state.generation + 1;
  return {
    effects: [{ generation: nextGen, publishKey, type: "publish" }],
    state: {
      generation: nextGen,
      publishKey,
      retryAttempt: 0,
      status: "publishing",
    },
  };
}

function transitionCancelPendingPublish(
  state: BackgroundSyncBridgeState,
): BackgroundSyncBridgeTransition {
  if (state.status === "clearing" || state.status === "clear-failed") {
    return state.pendingPublishKey === null
      ? noop(state)
      : { effects: [], state: { ...state, pendingPublishKey: null } };
  }
  if (
    state.status === "publishing" ||
    state.status === "publish-failed" ||
    state.status === "publish-exhausted"
  ) {
    return {
      effects: [],
      state: { generation: state.generation + 1, status: "idle" },
    };
  }
  return noop(state);
}

function transitionPublishFailed(
  state: BackgroundSyncBridgeState,
  event: Extract<
    BackgroundSyncBridgeEvent,
    { readonly type: "publish-failed" }
  >,
): BackgroundSyncBridgeTransition {
  if (state.status !== "publishing" || state.generation !== event.generation) {
    return noop(state);
  }
  if (state.retryAttempt >= MAX_PUBLISH_RETRY_ATTEMPTS) {
    return {
      effects: [],
      state: {
        generation: state.generation,
        publishKey: state.publishKey,
        status: "publish-exhausted",
      },
    };
  }
  const nextAttempt = state.retryAttempt + 1;
  return {
    effects: [
      {
        delayMs: retryDelayMs(event.baseRetryDelayMs, state.retryAttempt),
        generation: state.generation,
        type: "schedule-publish-retry",
      },
    ],
    state: {
      ...state,
      retryAttempt: nextAttempt,
      status: "publish-failed",
    },
  };
}

function transitionHostResumed(
  state: BackgroundSyncBridgeState,
): BackgroundSyncBridgeTransition {
  if (
    state.status === "publish-exhausted" ||
    state.status === "publish-failed"
  ) {
    const nextGen = state.generation + 1;
    return {
      effects: [
        { generation: nextGen, publishKey: state.publishKey, type: "publish" },
      ],
      state: {
        generation: nextGen,
        publishKey: state.publishKey,
        retryAttempt: 0,
        status: "publishing",
      },
    };
  }
  if (state.status === "clear-failed") {
    const nextGen = state.generation + 1;
    return {
      effects: [{ generation: nextGen, type: "clear" }],
      state: {
        generation: nextGen,
        pendingPublishKey: state.pendingPublishKey,
        retryAttempt: 0,
        status: "clearing",
      },
    };
  }
  return noop(state);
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
      return transitionClearSucceeded(state, event.generation);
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
          pendingPublishKey: state.pendingPublishKey,
          retryAttempt: state.retryAttempt,
          status: "clearing",
        },
      };
    }
    case "request-publish":
      return transitionRequestPublish(state, event.publishKey);
    case "cancel-pending-publish":
      return transitionCancelPendingPublish(state);
    case "publish-succeeded":
      return state.status === "publishing" &&
        state.generation === event.generation &&
        state.publishKey === event.publishKey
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
      return transitionPublishFailed(state, event);
    case "publish-retry-due": {
      if (
        state.status !== "publish-failed" ||
        state.generation !== event.generation
      ) {
        return noop(state);
      }
      const nextGen = state.generation + 1;
      return {
        effects: [
          {
            generation: nextGen,
            publishKey: state.publishKey,
            type: "publish",
          },
        ],
        state: {
          generation: nextGen,
          publishKey: state.publishKey,
          retryAttempt: state.retryAttempt,
          status: "publishing",
        },
      };
    }
    case "host-resumed":
      return transitionHostResumed(state);
  }
}
