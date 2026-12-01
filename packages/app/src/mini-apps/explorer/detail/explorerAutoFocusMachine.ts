export type ExplorerAutoFocusState =
  | { readonly status: "idle" }
  | {
      readonly status: "opening";
      /** The first folder shown; null while the tree loads. */
      readonly targetId: string | null;
    }
  | {
      readonly originId: string | null;
      readonly status: "awaiting-target";
      readonly targetId: string;
    }
  | {
      readonly status: "ready";
      readonly targetId: string;
    };

/** What took (or gave up) a one-shot focus: the folder's search box or list. */
export type ExplorerAutoFocusTarget = "list" | "search";

export type ExplorerAutoFocusEvent =
  | { readonly target: ExplorerAutoFocusTarget; readonly type: "consume" }
  | {
      readonly originId: string | null;
      readonly targetId: string;
      readonly type: "request";
    }
  | {
      readonly inContainerView: boolean;
      /** No folder is coming: the workspace is empty or its folders unavailable. */
      readonly noFolderToShow: boolean;
      readonly selectedId: string | null;
      readonly type: "sync-route";
    };

export const INITIAL_EXPLORER_AUTO_FOCUS_STATE: ExplorerAutoFocusState = {
  status: "idle",
};

/**
 * Where a newly opened Explorer starts: the first folder it shows focuses its
 * search box, and the request is pinned to that folder. Opening on anything
 * else (a document, the hub, an info page, an empty or unavailable workspace),
 * or leaving the first folder before its box took focus, settles to `idle`, so
 * a folder reached later never takes focus from the sidebar or the list.
 */
export const OPENING_EXPLORER_AUTO_FOCUS_STATE: ExplorerAutoFocusState = {
  status: "opening",
  targetId: null,
};

type ExplorerAutoFocusRoute = Extract<
  ExplorerAutoFocusEvent,
  { type: "sync-route" }
>;

// Pins the request to the first folder shown, and drops it once that folder
// is left or no folder is coming.
function syncOpeningRoute(
  state: Extract<ExplorerAutoFocusState, { status: "opening" }>,
  { noFolderToShow, selectedId }: ExplorerAutoFocusRoute,
): ExplorerAutoFocusState {
  if (state.targetId !== null) {
    return selectedId === state.targetId
      ? state
      : INITIAL_EXPLORER_AUTO_FOCUS_STATE;
  }
  if (selectedId !== null) {
    return { status: "opening", targetId: selectedId };
  }
  return noFolderToShow ? INITIAL_EXPLORER_AUTO_FOCUS_STATE : state;
}

function syncExplorerAutoFocusRoute(
  state: ExplorerAutoFocusState,
  event: ExplorerAutoFocusRoute,
): ExplorerAutoFocusState {
  const { inContainerView, selectedId } = event;
  if (state.status === "idle") {
    return state;
  }
  if (!inContainerView) {
    return INITIAL_EXPLORER_AUTO_FOCUS_STATE;
  }
  if (state.status === "opening") {
    return syncOpeningRoute(state, event);
  }
  if (state.status === "awaiting-target") {
    if (selectedId === state.targetId) {
      return { status: "ready", targetId: state.targetId };
    }
    return selectedId === state.originId
      ? state
      : INITIAL_EXPLORER_AUTO_FOCUS_STATE;
  }
  return selectedId === state.targetId
    ? state
    : INITIAL_EXPLORER_AUTO_FOCUS_STATE;
}

// Each target spends only its own request, so a search box still waiting for
// its window cannot cancel a drill-in's list focus, nor the list the box's.
function isRequestFor(
  state: ExplorerAutoFocusState,
  target: ExplorerAutoFocusTarget,
): boolean {
  switch (state.status) {
    case "idle":
      return false;
    case "opening":
      return target === "search";
    case "awaiting-target":
    case "ready":
      return target === "list";
  }
}

/**
 * Explicit state machine for Explorer's one-shot detail auto-focus: the search
 * box of the first folder shown after opening (`opening`), and the list after
 * a keyboard subfolder drill-in. Once `targetId` is reached (`ready`),
 * `originId` is dropped so navigating back to `originId` before the list
 * finishes loading clears the request instead of leaving stale focus armed for
 * a later click.
 */
export function transitionExplorerAutoFocus(
  state: ExplorerAutoFocusState,
  event: ExplorerAutoFocusEvent,
): ExplorerAutoFocusState {
  switch (event.type) {
    case "consume":
      return isRequestFor(state, event.target)
        ? INITIAL_EXPLORER_AUTO_FOCUS_STATE
        : state;

    case "request":
      return event.originId === event.targetId
        ? { status: "ready", targetId: event.targetId }
        : {
            originId: event.originId,
            status: "awaiting-target",
            targetId: event.targetId,
          };

    case "sync-route":
      return syncExplorerAutoFocusRoute(state, event);
  }
}
