/** When the page reads the group names again that it has missed. */
export type GroupNameRetryState =
  /** The last read has missed no name so far. */
  | { readonly status: "read"; readonly synced: boolean }
  /** Only a finished sync can bring what was missing. */
  | { readonly status: "missed"; readonly retryAt: number }
  /** A sync has finished. The next read waits for its time and a visible page. */
  | { readonly status: "due"; readonly retryAt: number };

export type GroupNameRetryEvent =
  /** `retry`: the read that was due. Any other may come before its time. */
  | { readonly type: "read-started"; readonly retry: boolean }
  | { readonly type: "names-missed"; readonly retryAt: number }
  | { readonly type: "sync-finished" };

export const INITIAL_GROUP_NAME_RETRY: GroupNameRetryState = {
  status: "read",
  synced: false,
};

function hasSynced(state: GroupNameRetryState): boolean {
  return state.status === "due" || (state.status === "read" && state.synced);
}

export function nextGroupNameRetry(
  state: GroupNameRetryState,
  event: GroupNameRetryEvent,
): GroupNameRetryState {
  switch (event.type) {
    case "read-started":
      return { status: "read", synced: !event.retry && hasSynced(state) };
    case "names-missed":
      return {
        retryAt: event.retryAt,
        status: hasSynced(state) ? "due" : "missed",
      };
    case "sync-finished":
      return state.status === "read"
        ? { status: "read", synced: true }
        : { retryAt: state.retryAt, status: "due" };
  }
}

/** Calls `read` when names are due and the page is visible, until `stop`. */
export function createGroupNameRetry(read: () => void): {
  readonly send: (event: GroupNameRetryEvent) => void;
  readonly stop: () => void;
} {
  let state = INITIAL_GROUP_NAME_RETRY;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const readIfDue = () => {
    clearTimeout(timer);
    if (state.status !== "due" || document.hidden) return;
    const waitMs = state.retryAt - Date.now();
    if (waitMs > 0) timer = setTimeout(readIfDue, waitMs);
    else read();
  };
  document.addEventListener("visibilitychange", readIfDue);
  return {
    send: (event) => {
      state = nextGroupNameRetry(state, event);
      readIfDue();
    },
    stop: () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", readIfDue);
    },
  };
}
