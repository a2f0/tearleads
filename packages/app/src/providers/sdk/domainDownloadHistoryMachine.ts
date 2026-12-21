import type {
  CompletedDownloadItem,
  DomainDownloadHistorySnapshot,
} from "@tearleads/client-sdk";

export const EMPTY_DOWNLOAD_HISTORY_SNAPSHOT: DomainDownloadHistorySnapshot = {
  completed: [],
};

/**
 * Single-flight read/clear lifecycle for an engine client's completed download
 * history. Every in-flight RPC carries a monotonic `requestId` so superseded
 * reads can never resurrect cleared or older items, and bursts of
 * `"sync-queues"` invalidations coalesce into at most one follow-up read.
 *
 * | state \ event   | refresh                | clear                              | load-succeeded(id)             | load-failed(id)                | clear-succeeded(id)             | clear-failed(id)               | unwatched           |
 * | --------------- | ---------------------- | ---------------------------------- | ------------------------------ | ------------------------------ | ------------------------------- | ------------------------------ | ------------------- |
 * | idle(r, s)      | loading(r+1, none, s)  | clearing(r+1, none, s)             | (same)                         | (same)                         | (same)                          | (same)                         | (same)              |
 * | loading(r,u,s)  | loading(r, reload, s)  | clearing(r+1, none, s)             | id!==r: same; else idle/reload | id!==r: same; else idle/reload | (same)                          | (same)                         | loading(r, none, s) |
 * | clearing(r,u,s) | clearing(r, reload, s) | u==="reload": clearing(r+1,none,s) | (same)                         | (same)                         | id!==r: same; else empty/reload | id!==r: same; else idle/reload | clearing(r, none,s) |
 */
export type DownloadHistoryStoreState =
  | {
      readonly requestId: number;
      readonly snapshot: DomainDownloadHistorySnapshot;
      readonly status: "idle";
    }
  | {
      readonly requestId: number;
      readonly rerun: "none" | "reload";
      readonly snapshot: DomainDownloadHistorySnapshot;
      readonly status: "loading";
    }
  | {
      readonly requestId: number;
      readonly rerun: "none" | "reload";
      readonly snapshot: DomainDownloadHistorySnapshot;
      readonly status: "clearing";
    };

export type DownloadHistoryStoreEvent =
  | { readonly type: "refresh" }
  | { readonly type: "clear" }
  | {
      readonly items: ReadonlyArray<CompletedDownloadItem>;
      readonly requestId: number;
      readonly type: "load-succeeded";
    }
  | { readonly requestId: number; readonly type: "load-failed" }
  | { readonly requestId: number; readonly type: "clear-succeeded" }
  | { readonly requestId: number; readonly type: "clear-failed" }
  | { readonly type: "unwatched" };

export type DownloadHistoryStoreEffect =
  | { readonly requestId: number; readonly type: "load" }
  | { readonly requestId: number; readonly type: "clear" };

export interface DownloadHistoryStoreTransition {
  readonly effect: DownloadHistoryStoreEffect | null;
  readonly state: DownloadHistoryStoreState;
}

export const INITIAL_DOWNLOAD_HISTORY_STATE: DownloadHistoryStoreState = {
  requestId: 0,
  snapshot: EMPTY_DOWNLOAD_HISTORY_SNAPSHOT,
  status: "idle",
};

function assertNever(value: never): never {
  throw new Error(`Unhandled download history value: ${String(value)}`);
}

function areCompletedDownloadItemsEqual(
  left: CompletedDownloadItem,
  right: CompletedDownloadItem,
): boolean {
  if (left.objectKind !== right.objectKind) return false;
  if (
    left.localId !== right.localId ||
    left.documentId !== right.documentId ||
    left.title !== right.title
  ) {
    return false;
  }
  switch (left.objectKind) {
    case "container":
      return right.objectKind === "container";
    case "document":
      return (
        right.objectKind === "document" &&
        left.containerId === right.containerId
      );
    case "attachment":
      return (
        right.objectKind === "attachment" &&
        left.slotId === right.slotId &&
        left.fileName === right.fileName &&
        left.containerId === right.containerId &&
        left.storageKey === right.storageKey &&
        left.blobId === right.blobId
      );
    default:
      return assertNever(left);
  }
}

function areCompletedDownloadListsEqual(
  left: ReadonlyArray<CompletedDownloadItem>,
  right: ReadonlyArray<CompletedDownloadItem>,
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (!a || !b || !areCompletedDownloadItemsEqual(a, b)) return false;
  }
  return true;
}

function resolveLoadedSnapshot(
  current: DomainDownloadHistorySnapshot,
  items: ReadonlyArray<CompletedDownloadItem>,
): DomainDownloadHistorySnapshot {
  if (items.length === 0) {
    return current.completed.length === 0
      ? current
      : EMPTY_DOWNLOAD_HISTORY_SNAPSHOT;
  }
  if (areCompletedDownloadListsEqual(current.completed, items)) {
    return current;
  }
  return { completed: [...items] };
}

function settleInFlight(
  requestId: number,
  rerun: "none" | "reload",
  snapshot: DomainDownloadHistorySnapshot,
): DownloadHistoryStoreTransition {
  if (rerun === "reload") {
    const nextRequestId = requestId + 1;
    return {
      effect: { requestId: nextRequestId, type: "load" },
      state: {
        requestId: nextRequestId,
        rerun: "none",
        snapshot,
        status: "loading",
      },
    };
  }
  return {
    effect: null,
    state: {
      requestId,
      snapshot,
      status: "idle",
    },
  };
}

function transitionRefresh(
  state: DownloadHistoryStoreState,
): DownloadHistoryStoreTransition {
  if (state.status === "idle") {
    const nextRequestId = state.requestId + 1;
    return {
      effect: { requestId: nextRequestId, type: "load" },
      state: {
        requestId: nextRequestId,
        rerun: "none",
        snapshot: state.snapshot,
        status: "loading",
      },
    };
  }
  if (state.rerun === "reload") return { effect: null, state };
  return { effect: null, state: { ...state, rerun: "reload" } };
}

function transitionClear(
  state: DownloadHistoryStoreState,
): DownloadHistoryStoreTransition {
  if (state.status === "clearing" && state.rerun === "none") {
    return { effect: null, state };
  }
  const nextRequestId = state.requestId + 1;
  return {
    effect: { requestId: nextRequestId, type: "clear" },
    state: {
      requestId: nextRequestId,
      rerun: "none",
      snapshot: state.snapshot,
      status: "clearing",
    },
  };
}

function transitionLoadSettled(
  state: DownloadHistoryStoreState,
  requestId: number,
  items: ReadonlyArray<CompletedDownloadItem> | null,
): DownloadHistoryStoreTransition {
  if (state.status !== "loading" || state.requestId !== requestId) {
    return { effect: null, state };
  }
  const nextSnapshot =
    items === null
      ? state.snapshot
      : resolveLoadedSnapshot(state.snapshot, items);
  return settleInFlight(state.requestId, state.rerun, nextSnapshot);
}

function transitionClearSettled(
  state: DownloadHistoryStoreState,
  requestId: number,
  succeeded: boolean,
): DownloadHistoryStoreTransition {
  if (state.status !== "clearing" || state.requestId !== requestId) {
    return { effect: null, state };
  }
  const nextSnapshot =
    succeeded && state.snapshot.completed.length > 0
      ? EMPTY_DOWNLOAD_HISTORY_SNAPSHOT
      : state.snapshot;
  return settleInFlight(state.requestId, state.rerun, nextSnapshot);
}

function transitionUnwatched(
  state: DownloadHistoryStoreState,
): DownloadHistoryStoreTransition {
  if (state.status === "idle" || state.rerun === "none") {
    return { effect: null, state };
  }
  return { effect: null, state: { ...state, rerun: "none" } };
}

export function transitionDownloadHistoryStore(
  state: DownloadHistoryStoreState,
  event: DownloadHistoryStoreEvent,
): DownloadHistoryStoreTransition {
  switch (event.type) {
    case "refresh":
      return transitionRefresh(state);
    case "clear":
      return transitionClear(state);
    case "load-succeeded":
      return transitionLoadSettled(state, event.requestId, event.items);
    case "load-failed":
      return transitionLoadSettled(state, event.requestId, null);
    case "clear-succeeded":
      return transitionClearSettled(state, event.requestId, true);
    case "clear-failed":
      return transitionClearSettled(state, event.requestId, false);
    case "unwatched":
      return transitionUnwatched(state);
    default:
      return assertNever(event);
  }
}
