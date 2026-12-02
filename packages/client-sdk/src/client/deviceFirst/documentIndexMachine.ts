/**
 * What the latest pass over a local document index reported. `ready` comes
 * only from a completed pass; a running one reads as `indexing`.
 */
export type DocumentIndexState =
  | { readonly status: "idle" }
  | {
      readonly indexedCount: number;
      readonly status: "indexing";
      readonly totalCount: number;
    }
  | {
      readonly indexedCount: number;
      readonly status: "ready";
      readonly totalCount: number;
    }
  | { readonly message: string; readonly status: "error" };

/** One local document index, as hosts read it. */
export interface DocumentIndexSnapshot {
  /**
   * Advances when a finished pass may have changed what a query over the
   * index returns: it indexed documents, or a document change or a refresh
   * request started it. Hosts re-run their queries when it moves.
   */
  readonly revision: number;
  readonly state: DocumentIndexState;
}

interface DocumentIndexPassRequest {
  /** Advance the revision when the pass finishes, even if it indexed nothing. */
  readonly forceRefresh: boolean;
  /** Publish each batch's progress while the pass runs. */
  readonly reportProgress: boolean;
}

/** One incremental pass; `passId` tags its results so stale ones are dropped. */
export interface DocumentIndexPass extends DocumentIndexPassRequest {
  readonly passId: number;
}

export type DocumentIndexPhase =
  | { readonly status: "stopped" }
  | { readonly status: "idle" }
  | {
      readonly pass: DocumentIndexPass;
      /** At most one pass waits behind the running one; requests merge into it. */
      readonly queued: DocumentIndexPassRequest | null;
      readonly status: "running";
    };

export interface DocumentIndexMachineState {
  /** Never reused, so a pass from an earlier start cannot settle a later one. */
  readonly lastPassId: number;
  readonly phase: DocumentIndexPhase;
  readonly snapshot: DocumentIndexSnapshot;
}

export type DocumentIndexEvent =
  | { readonly type: "start" }
  | { readonly type: "stop" }
  | ({ readonly type: "request" } & DocumentIndexPassRequest)
  | {
      readonly indexedCount: number;
      readonly passId: number;
      readonly totalCount: number;
      readonly type: "progress";
    }
  | {
      readonly indexedCount: number;
      readonly indexedThisRun: number;
      readonly passId: number;
      readonly totalCount: number;
      readonly type: "completed";
    }
  | {
      readonly message: string;
      readonly passId: number;
      readonly type: "failed";
    }
  /** The pass ended without a result: it was aborted or its database closed. */
  | { readonly passId: number; readonly type: "abandoned" };

export type DocumentIndexEffect =
  | { readonly type: "none" }
  | { readonly pass: DocumentIndexPass; readonly type: "begin" };

export interface DocumentIndexTransition {
  readonly effect: DocumentIndexEffect;
  readonly state: DocumentIndexMachineState;
}

const NO_EFFECT: DocumentIndexEffect = { type: "none" };
const IDLE_INDEX_STATE: DocumentIndexState = { status: "idle" };

export const INITIAL_DOCUMENT_INDEX_MACHINE_STATE: DocumentIndexMachineState = {
  lastPassId: 0,
  phase: { status: "stopped" },
  snapshot: { revision: 0, state: IDLE_INDEX_STATE },
};

type RunningPhase = Extract<DocumentIndexPhase, { status: "running" }>;

function unchanged(state: DocumentIndexMachineState): DocumentIndexTransition {
  return { effect: NO_EFFECT, state };
}

function sameIndexState(
  left: DocumentIndexState,
  right: DocumentIndexState,
): boolean {
  switch (left.status) {
    case "idle":
      return right.status === "idle";
    case "error":
      return right.status === "error" && right.message === left.message;
    case "indexing":
    case "ready":
      return (
        right.status === left.status &&
        right.indexedCount === left.indexedCount &&
        right.totalCount === left.totalCount
      );
  }
}

/** The snapshot with `next` applied, or the same object when nothing changed. */
function nextSnapshot(
  snapshot: DocumentIndexSnapshot,
  next: DocumentIndexState,
  revision = snapshot.revision,
): DocumentIndexSnapshot {
  return revision === snapshot.revision && sameIndexState(snapshot.state, next)
    ? snapshot
    : { revision, state: next };
}

function runningPass(
  state: DocumentIndexMachineState,
  passId: number,
): RunningPhase | null {
  return state.phase.status === "running" && state.phase.pass.passId === passId
    ? state.phase
    : null;
}

function beginPass(
  state: DocumentIndexMachineState,
  request: DocumentIndexPassRequest,
  snapshot: DocumentIndexSnapshot,
): DocumentIndexTransition {
  const pass: DocumentIndexPass = {
    forceRefresh: request.forceRefresh,
    passId: state.lastPassId + 1,
    reportProgress: request.reportProgress,
  };
  return {
    effect: { pass, type: "begin" },
    state: {
      lastPassId: pass.passId,
      phase: { pass, queued: null, status: "running" },
      snapshot,
    },
  };
}

/** The running pass ended: start the queued one, if any, else go idle. */
function settle(
  state: DocumentIndexMachineState,
  running: RunningPhase,
  snapshot: DocumentIndexSnapshot,
): DocumentIndexTransition {
  if (running.queued) {
    return beginPass(state, running.queued, snapshot);
  }
  return {
    effect: NO_EFFECT,
    state: { ...state, phase: { status: "idle" }, snapshot },
  };
}

function mergeRequests(
  queued: DocumentIndexPassRequest | null,
  request: DocumentIndexPassRequest,
): DocumentIndexPassRequest {
  return {
    forceRefresh: (queued?.forceRefresh ?? false) || request.forceRefresh,
    reportProgress: (queued?.reportProgress ?? false) || request.reportProgress,
  };
}

function transitionRequest(
  state: DocumentIndexMachineState,
  request: DocumentIndexPassRequest,
): DocumentIndexTransition {
  switch (state.phase.status) {
    case "stopped":
      return unchanged(state);
    case "idle":
      return beginPass(state, request, state.snapshot);
    case "running":
      return {
        effect: NO_EFFECT,
        state: {
          ...state,
          phase: {
            ...state.phase,
            queued: mergeRequests(state.phase.queued, request),
          },
        },
      };
  }
}

/**
 * A running pass's progress. Only `completed` makes an index ready, together
 * with the revision it publishes, so a pass reporting it has caught up leaves
 * a ready index as it is and otherwise reads as still indexing.
 */
function progressState(
  current: DocumentIndexState,
  event: Extract<DocumentIndexEvent, { type: "progress" }>,
): DocumentIndexState {
  if (current.status === "ready" && event.indexedCount >= event.totalCount) {
    return current;
  }
  return {
    indexedCount: event.indexedCount,
    status: "indexing",
    totalCount: event.totalCount,
  };
}

type DocumentIndexPassEvent = Extract<
  DocumentIndexEvent,
  { readonly passId: number }
>;

/** A pass's result, applied only while that pass is the running one. */
function transitionPassEvent(
  state: DocumentIndexMachineState,
  event: DocumentIndexPassEvent,
): DocumentIndexTransition {
  const running = runningPass(state, event.passId);
  if (!running) {
    return unchanged(state);
  }
  switch (event.type) {
    case "progress":
      return running.pass.reportProgress
        ? {
            effect: NO_EFFECT,
            state: {
              ...state,
              snapshot: nextSnapshot(
                state.snapshot,
                progressState(state.snapshot.state, event),
              ),
            },
          }
        : unchanged(state);
    case "completed": {
      const advances = running.pass.forceRefresh || event.indexedThisRun > 0;
      return settle(
        state,
        running,
        nextSnapshot(
          state.snapshot,
          {
            indexedCount: event.indexedCount,
            status: "ready",
            totalCount: event.totalCount,
          },
          state.snapshot.revision + (advances ? 1 : 0),
        ),
      );
    }
    case "failed":
      return settle(
        state,
        running,
        nextSnapshot(state.snapshot, {
          message: event.message,
          status: "error",
        }),
      );
    case "abandoned":
      // Progress it reported is now stale; a state it never touched stands.
      return settle(
        state,
        running,
        state.snapshot.state.status === "indexing"
          ? nextSnapshot(state.snapshot, IDLE_INDEX_STATE)
          : state.snapshot,
      );
  }
}

/**
 * One local document index's maintenance: whether its maintainer runs, the
 * pass in flight with the one queued behind it, and the snapshot hosts read.
 * Results carry their pass id; any that is not the running pass's is ignored,
 * so a pass started before a stop cannot settle one started after it.
 */
export function transitionDocumentIndex(
  state: DocumentIndexMachineState,
  event: DocumentIndexEvent,
): DocumentIndexTransition {
  switch (event.type) {
    case "start":
      return state.phase.status === "stopped"
        ? { effect: NO_EFFECT, state: { ...state, phase: { status: "idle" } } }
        : unchanged(state);
    case "stop":
      return state.phase.status === "stopped"
        ? unchanged(state)
        : {
            effect: NO_EFFECT,
            state: {
              ...state,
              phase: { status: "stopped" },
              snapshot: nextSnapshot(state.snapshot, IDLE_INDEX_STATE),
            },
          };
    case "request":
      return transitionRequest(state, event);
    case "progress":
    case "completed":
    case "failed":
    case "abandoned":
      return transitionPassEvent(state, event);
  }
}
