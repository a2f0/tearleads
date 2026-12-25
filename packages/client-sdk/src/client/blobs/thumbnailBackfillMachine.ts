/** Where the thumbnail backfill stands for the open database. */
export type ThumbnailBackfillPhase =
  | { readonly status: "off" }
  | { readonly status: "waiting" }
  | {
      readonly status: "running";
      readonly done: number;
      readonly total: number;
    }
  | { readonly status: "idle" };

export interface ThumbnailBackfillState {
  /** Internal identifier of the in-flight pass; null when not running. */
  readonly activeRun: number | null;
  /** The open database and identity; null while none is ready. */
  readonly databaseKey: string | null;
  /** The device setting, and false when the host draws no thumbnails. */
  readonly enabled: boolean;
  readonly nextRun: number;
  readonly phase: ThumbnailBackfillPhase;
  /** A pass was requested while one ran; another starts when it finishes. */
  readonly rerunRequested: boolean;
}

export type ThumbnailBackfillEvent =
  | { readonly type: "settingChanged"; readonly enabled: boolean }
  | { readonly type: "databaseChanged"; readonly databaseKey: string | null }
  | { readonly type: "requested" }
  | {
      readonly type: "progressed";
      readonly run: number;
      readonly done: number;
      readonly total: number;
    }
  | { readonly type: "finished"; readonly run: number }
  /** The client ended its scope's background work; the database stays open. */
  | { readonly type: "stopped" };

export type ThumbnailBackfillEffect =
  | { readonly type: "start"; readonly run: number }
  | { readonly type: "abort"; readonly run: number };

export interface ThumbnailBackfillTransition {
  readonly effects: ReadonlyArray<ThumbnailBackfillEffect>;
  readonly state: ThumbnailBackfillState;
}

export function initialThumbnailBackfillState(
  enabled: boolean,
): ThumbnailBackfillState {
  return {
    activeRun: null,
    databaseKey: null,
    enabled,
    nextRun: 1,
    phase: enabled ? { status: "waiting" } : { status: "off" },
    rerunRequested: false,
  };
}

function unchanged(state: ThumbnailBackfillState): ThumbnailBackfillTransition {
  return { effects: [], state };
}

/** A resting phase, kept as is when unchanged so listeners hear nothing. */
function resting(
  state: ThumbnailBackfillState,
  status: "off" | "waiting",
): ThumbnailBackfillPhase {
  return state.phase.status === status ? state.phase : { status };
}

/** Starts a pass for the open database when the setting is on. */
function start(state: ThumbnailBackfillState): ThumbnailBackfillTransition {
  const run = state.nextRun;
  return {
    effects: [{ run, type: "start" }],
    state: {
      ...state,
      activeRun: run,
      nextRun: run + 1,
      phase: { done: 0, status: "running", total: 0 },
      rerunRequested: false,
    },
  };
}

/**
 * A changed setting or database ends any pass, which belonged to the old
 * one, and starts another when the setting is on and a database is ready.
 */
function restart(state: ThumbnailBackfillState): ThumbnailBackfillTransition {
  const aborted: ThumbnailBackfillEffect[] =
    state.activeRun !== null ? [{ run: state.activeRun, type: "abort" }] : [];
  if (!state.enabled)
    return {
      effects: aborted,
      state: {
        ...state,
        activeRun: null,
        phase: resting(state, "off"),
        rerunRequested: false,
      },
    };
  if (state.databaseKey === null)
    return {
      effects: aborted,
      state: {
        ...state,
        activeRun: null,
        phase: resting(state, "waiting"),
        rerunRequested: false,
      },
    };
  const started = start(state);
  return {
    effects: [...aborted, ...started.effects],
    state: started.state,
  };
}

/**
 * A pass under way may already have passed what the request is for, so one
 * more runs after it. Off or waiting, there is nothing to run yet.
 */
function requested(state: ThumbnailBackfillState): ThumbnailBackfillTransition {
  if (state.phase.status === "idle") return start(state);
  return state.phase.status === "running"
    ? unchanged({ ...state, rerunRequested: true })
    : unchanged(state);
}

function isCurrentRun(state: ThumbnailBackfillState, run: number): boolean {
  return state.phase.status === "running" && state.activeRun === run;
}

/**
 * Ends the pass under way without forgetting the database, so a later request
 * or the next database starts afresh.
 */
function stopped(state: ThumbnailBackfillState): ThumbnailBackfillTransition {
  if (state.activeRun === null)
    return unchanged({ ...state, rerunRequested: false });
  return {
    effects: [{ run: state.activeRun, type: "abort" }],
    state: {
      ...state,
      activeRun: null,
      phase: { status: "idle" },
      rerunRequested: false,
    },
  };
}

function finished(state: ThumbnailBackfillState): ThumbnailBackfillTransition {
  return state.rerunRequested
    ? start(state)
    : unchanged({ ...state, activeRun: null, phase: { status: "idle" } });
}

export function transitionThumbnailBackfill(
  state: ThumbnailBackfillState,
  event: ThumbnailBackfillEvent,
): ThumbnailBackfillTransition {
  switch (event.type) {
    case "settingChanged":
      return event.enabled === state.enabled
        ? unchanged(state)
        : restart({ ...state, enabled: event.enabled });
    case "databaseChanged":
      return event.databaseKey === state.databaseKey
        ? unchanged(state)
        : restart({ ...state, databaseKey: event.databaseKey });
    case "requested":
      return requested(state);
    case "progressed":
      return isCurrentRun(state, event.run) && state.phase.status === "running"
        ? unchanged({
            ...state,
            phase: { done: event.done, status: "running", total: event.total },
          })
        : unchanged(state);
    case "finished":
      return isCurrentRun(state, event.run)
        ? finished(state)
        : unchanged(state);
    case "stopped":
      return stopped(state);
  }
}
