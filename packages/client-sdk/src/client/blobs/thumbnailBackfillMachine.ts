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

/** Internal phase carrying the active pass id alongside `status: "running"`. */
export type InternalThumbnailBackfillPhase =
  | { readonly status: "off" }
  | { readonly status: "waiting" }
  | {
      readonly status: "running";
      readonly run: number;
      readonly done: number;
      readonly total: number;
    }
  | { readonly status: "idle" };

export interface ThumbnailBackfillState {
  /** The open database and identity; null while none is ready. */
  readonly databaseKey: string | null;
  /** The device setting, and false when the host draws no thumbnails. */
  readonly enabled: boolean;
  readonly nextRun: number;
  readonly phase: InternalThumbnailBackfillPhase;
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

/** Strips the internal pass counter from an internal backfill phase. */
export function publicThumbnailBackfillPhase(
  phase: InternalThumbnailBackfillPhase,
): ThumbnailBackfillPhase {
  return phase.status === "running"
    ? { done: phase.done, status: "running", total: phase.total }
    : phase;
}

export function initialThumbnailBackfillState(
  enabled: boolean,
): ThumbnailBackfillState {
  return {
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
): InternalThumbnailBackfillPhase {
  return state.phase.status === status ? state.phase : { status };
}

/** Starts a pass for the open database when the setting is on. */
function start(state: ThumbnailBackfillState): ThumbnailBackfillTransition {
  const run = state.nextRun;
  return {
    effects: [{ run, type: "start" }],
    state: {
      ...state,
      nextRun: run + 1,
      phase: { done: 0, run, status: "running", total: 0 },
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
    state.phase.status === "running"
      ? [{ run: state.phase.run, type: "abort" }]
      : [];
  if (!state.enabled)
    return {
      effects: aborted,
      state: { ...state, phase: resting(state, "off"), rerunRequested: false },
    };
  if (state.databaseKey === null)
    return {
      effects: aborted,
      state: {
        ...state,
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
  return state.phase.status === "running" && state.phase.run === run;
}

/**
 * Ends the pass under way without forgetting the database, so a later request
 * or the next database starts afresh.
 */
function stopped(state: ThumbnailBackfillState): ThumbnailBackfillTransition {
  if (state.phase.status !== "running")
    return unchanged({ ...state, rerunRequested: false });
  return {
    effects: [{ run: state.phase.run, type: "abort" }],
    state: { ...state, phase: { status: "idle" }, rerunRequested: false },
  };
}

function finished(state: ThumbnailBackfillState): ThumbnailBackfillTransition {
  return state.rerunRequested
    ? start(state)
    : unchanged({ ...state, phase: { status: "idle" } });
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
            phase: { ...state.phase, done: event.done, total: event.total },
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
