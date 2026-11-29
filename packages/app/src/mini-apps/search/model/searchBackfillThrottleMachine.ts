import type { DocumentSearchBackfillProgress } from "@tearleads/client-sdk";

export type SearchBackfillProgressThrottleState =
  | { readonly status: "unseeded" }
  | {
      readonly lastRefreshAtMs: number | null;
      readonly lastRefreshedIndexedCount: number;
      readonly status: "idle";
    }
  | {
      readonly lastRefreshAtMs: number;
      readonly lastRefreshedIndexedCount: number;
      readonly latestIndexedCount: number;
      readonly status: "throttled";
    };

export type SearchBackfillProgressThrottleEvent =
  | { readonly type: "reset" }
  | {
      readonly intervalMs: number;
      readonly nowMs: number;
      readonly progress: DocumentSearchBackfillProgress;
      readonly type: "progress";
    }
  | {
      readonly nowMs: number;
      readonly type: "timer-fired";
    };

export type SearchBackfillProgressThrottleEffect =
  | { readonly type: "none" }
  | { readonly type: "cancel-timer" }
  | { readonly type: "flush" }
  | { readonly delayMs: number; readonly type: "schedule" };

export interface SearchBackfillProgressThrottleTransition {
  readonly effect: SearchBackfillProgressThrottleEffect;
  readonly state: SearchBackfillProgressThrottleState;
}

export const INITIAL_SEARCH_BACKFILL_PROGRESS_THROTTLE_STATE: SearchBackfillProgressThrottleState =
  { status: "unseeded" };

type ProgressEvent = Extract<
  SearchBackfillProgressThrottleEvent,
  { type: "progress" }
>;

function transitionIdleProgress(
  state: Extract<SearchBackfillProgressThrottleState, { status: "idle" }>,
  event: ProgressEvent,
): SearchBackfillProgressThrottleTransition {
  const { indexedCount } = event.progress;
  if (indexedCount <= state.lastRefreshedIndexedCount) {
    return { effect: { type: "none" }, state };
  }
  const elapsed =
    state.lastRefreshAtMs === null
      ? event.intervalMs
      : event.nowMs - state.lastRefreshAtMs;
  if (elapsed >= event.intervalMs) {
    return {
      effect: { type: "flush" },
      state: {
        lastRefreshAtMs: event.nowMs,
        lastRefreshedIndexedCount: indexedCount,
        status: "idle",
      },
    };
  }
  return {
    effect: {
      delayMs: Math.max(0, event.intervalMs - elapsed),
      type: "schedule",
    },
    state: {
      lastRefreshAtMs: state.lastRefreshAtMs ?? event.nowMs,
      lastRefreshedIndexedCount: state.lastRefreshedIndexedCount,
      latestIndexedCount: indexedCount,
      status: "throttled",
    },
  };
}

function transitionThrottledProgress(
  state: Extract<SearchBackfillProgressThrottleState, { status: "throttled" }>,
  event: ProgressEvent,
): SearchBackfillProgressThrottleTransition {
  const latestIndexedCount = Math.max(
    state.latestIndexedCount,
    event.progress.indexedCount,
  );
  if (event.nowMs - state.lastRefreshAtMs >= event.intervalMs) {
    return {
      effect: { type: "flush" },
      state: {
        lastRefreshAtMs: event.nowMs,
        lastRefreshedIndexedCount: latestIndexedCount,
        status: "idle",
      },
    };
  }
  return {
    effect: { type: "none" },
    state:
      latestIndexedCount === state.latestIndexedCount
        ? state
        : { ...state, latestIndexedCount },
  };
}

function transitionProgressEvent(
  state: SearchBackfillProgressThrottleState,
  event: ProgressEvent,
): SearchBackfillProgressThrottleTransition {
  const { indexedCount, totalCount } = event.progress;
  if (indexedCount >= totalCount) {
    return {
      effect:
        state.status === "throttled"
          ? { type: "cancel-timer" }
          : { type: "none" },
      state: {
        lastRefreshAtMs:
          state.status === "unseeded" ? null : state.lastRefreshAtMs,
        lastRefreshedIndexedCount: indexedCount,
        status: "idle",
      },
    };
  }

  if (state.status === "unseeded") {
    return {
      effect: { type: "none" },
      state: {
        lastRefreshAtMs: null,
        lastRefreshedIndexedCount: indexedCount,
        status: "idle",
      },
    };
  }

  return state.status === "idle"
    ? transitionIdleProgress(state, event)
    : transitionThrottledProgress(state, event);
}

export function transitionSearchBackfillProgressThrottle(
  state: SearchBackfillProgressThrottleState,
  event: SearchBackfillProgressThrottleEvent,
): SearchBackfillProgressThrottleTransition {
  switch (event.type) {
    case "reset":
      return {
        effect:
          state.status === "throttled"
            ? { type: "cancel-timer" }
            : { type: "none" },
        state: INITIAL_SEARCH_BACKFILL_PROGRESS_THROTTLE_STATE,
      };
    case "progress":
      return transitionProgressEvent(state, event);
    case "timer-fired":
      if (state.status !== "throttled") {
        return { effect: { type: "none" }, state };
      }
      if (state.latestIndexedCount <= state.lastRefreshedIndexedCount) {
        return {
          effect: { type: "none" },
          state: {
            lastRefreshAtMs: state.lastRefreshAtMs,
            lastRefreshedIndexedCount: state.lastRefreshedIndexedCount,
            status: "idle",
          },
        };
      }
      return {
        effect: { type: "flush" },
        state: {
          lastRefreshAtMs: event.nowMs,
          lastRefreshedIndexedCount: state.latestIndexedCount,
          status: "idle",
        },
      };
  }
}
