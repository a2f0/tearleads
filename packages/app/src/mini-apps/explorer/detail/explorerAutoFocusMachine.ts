export type ExplorerAutoFocusState =
  | { readonly status: "idle" }
  | {
      readonly status: "opening";
      /** The first folder shown; null while the tree loads. */
      readonly targetId: string | null;
    }
  | {
      readonly originFocus: Element | null;
      readonly originId: string | null;
      readonly source: "drill-in";
      readonly status: "awaiting-target";
      readonly targetId: string;
    }
  | {
      readonly originFocus: Element | null;
      readonly source: "external";
      readonly status: "awaiting-target";
      readonly targetId: string;
    }
  | {
      readonly originFocus: Element | null;
      readonly status: "ready";
      readonly targetId: string;
    };

/** What took (or gave up) a one-shot focus: the folder's search box or list. */
export type ExplorerAutoFocusTarget = "list" | "search";

export type ExplorerAutoFocusEvent =
  | { readonly target: ExplorerAutoFocusTarget; readonly type: "consume" }
  | {
      readonly originFocus?: Element | null | undefined;
      readonly originId: string | null;
      readonly targetId: string;
      readonly type: "request";
    }
  | {
      readonly originFocus?: Element | null | undefined;
      readonly targetId: string;
      readonly type: "request-external";
    }
  | {
      /**
       * True when an external focus handoff for Explorer is already queued on
       * the mini-app bus, so `opening` settles to `idle` instead of focusing
       * the folder search box before the bus message is claimed.
       */
      readonly hasPendingExternalFocus?: boolean | undefined;
      readonly inContainerView: boolean;
      /** No folder is coming: the workspace is empty or its folders unavailable. */
      readonly noFolderToShow: boolean;
      /**
       * Container targeted by Explorer's route when routed, or `undefined` when
       * unrouted. Drops a pending external handoff if the route moves elsewhere
       * before the target arrives.
       */
      readonly routeTargetId?: string | null | undefined;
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
// is left, no folder is coming, or an external bus handoff supersedes it.
function syncOpeningRoute(
  state: Extract<ExplorerAutoFocusState, { status: "opening" }>,
  {
    hasPendingExternalFocus,
    noFolderToShow,
    selectedId,
  }: ExplorerAutoFocusRoute,
): ExplorerAutoFocusState {
  if (hasPendingExternalFocus) {
    return INITIAL_EXPLORER_AUTO_FOCUS_STATE;
  }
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

// An external handoff (e.g. opening a folder from Search over the mini-app bus)
// may arrive while Explorer is still loading its tree, transiently showing the
// default root before the route commits, or leaving a document view. Keep
// waiting until the target folder is shown or the route moves elsewhere.
function syncExternalAwaitingRoute(
  state: Extract<
    ExplorerAutoFocusState,
    { source: "external"; status: "awaiting-target" }
  >,
  event: ExplorerAutoFocusRoute,
): ExplorerAutoFocusState {
  if (event.inContainerView && event.selectedId === state.targetId) {
    return {
      originFocus: state.originFocus,
      status: "ready",
      targetId: state.targetId,
    };
  }
  if (event.noFolderToShow) {
    return INITIAL_EXPLORER_AUTO_FOCUS_STATE;
  }
  if (
    event.routeTargetId !== undefined &&
    event.routeTargetId !== state.targetId
  ) {
    return INITIAL_EXPLORER_AUTO_FOCUS_STATE;
  }
  return state;
}

function syncExplorerAutoFocusRoute(
  state: ExplorerAutoFocusState,
  event: ExplorerAutoFocusRoute,
): ExplorerAutoFocusState {
  const { inContainerView, selectedId } = event;
  if (state.status === "idle") {
    return state;
  }
  if (state.status === "awaiting-target" && state.source === "external") {
    return syncExternalAwaitingRoute(state, event);
  }
  if (!inContainerView) {
    return INITIAL_EXPLORER_AUTO_FOCUS_STATE;
  }
  if (state.status === "opening") {
    return syncOpeningRoute(state, event);
  }
  if (state.status === "awaiting-target") {
    if (selectedId === state.targetId) {
      return {
        originFocus: state.originFocus,
        status: "ready",
        targetId: state.targetId,
      };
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
 * opening a subfolder inside Explorer (`drill-in`) or navigating to a folder
 * from another mini-app over the bus (`external`). Once `targetId` is reached
 * (`ready`), `originId` is dropped so navigating back to `originId` before the
 * list finishes loading clears the request instead of leaving stale focus armed
 * for a later click. `originFocus` rides on the list states so settling to
 * `idle` always releases the DOM reference atomically.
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

    case "request": {
      const originFocus = event.originFocus ?? null;
      return event.originId === event.targetId
        ? { originFocus, status: "ready", targetId: event.targetId }
        : {
            originFocus,
            originId: event.originId,
            source: "drill-in",
            status: "awaiting-target",
            targetId: event.targetId,
          };
    }

    case "request-external":
      return {
        originFocus: event.originFocus ?? null,
        source: "external",
        status: "awaiting-target",
        targetId: event.targetId,
      };

    case "sync-route":
      return syncExplorerAutoFocusRoute(state, event);
  }
}
