export type ExplorerAutoFocusState =
  | { readonly status: "idle" }
  | { readonly status: "opening" }
  | {
      readonly originId: string | null;
      readonly status: "awaiting-target";
      readonly targetId: string;
    }
  | {
      readonly status: "ready";
      readonly targetId: string;
    };

export type ExplorerAutoFocusEvent =
  | { readonly type: "consume" }
  | {
      readonly originId: string | null;
      readonly targetId: string;
      readonly type: "request";
    }
  | {
      readonly inContainerView: boolean;
      readonly selectedId: string | null;
      readonly type: "sync-route";
    };

export const INITIAL_EXPLORER_AUTO_FOCUS_STATE: ExplorerAutoFocusState = {
  status: "idle",
};

/**
 * Where a newly opened Explorer starts: the first folder it shows focuses its
 * search box. Opening on anything else (a document, the hub, an info page)
 * settles to `idle`, so a folder reached later never takes focus from the
 * sidebar or the list.
 */
export const OPENING_EXPLORER_AUTO_FOCUS_STATE: ExplorerAutoFocusState = {
  status: "opening",
};

function syncExplorerAutoFocusRoute(
  state: ExplorerAutoFocusState,
  inContainerView: boolean,
  selectedId: string | null,
): ExplorerAutoFocusState {
  if (state.status === "idle") {
    return state;
  }
  if (!inContainerView) {
    return INITIAL_EXPLORER_AUTO_FOCUS_STATE;
  }
  if (state.status === "opening") {
    return state;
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
      return state.status === "idle"
        ? state
        : INITIAL_EXPLORER_AUTO_FOCUS_STATE;

    case "request":
      return event.originId === event.targetId
        ? { status: "ready", targetId: event.targetId }
        : {
            originId: event.originId,
            status: "awaiting-target",
            targetId: event.targetId,
          };

    case "sync-route":
      return syncExplorerAutoFocusRoute(
        state,
        event.inContainerView,
        event.selectedId,
      );
  }
}
