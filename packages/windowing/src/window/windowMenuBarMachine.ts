export type WindowMenuFocusEdge = "first" | "last";

export type WindowMenuBarState =
  | {
      readonly activeIndex: number;
      readonly status: "closed";
    }
  | {
      readonly activeIndex: number;
      readonly focusEdge: WindowMenuFocusEdge | null;
      readonly focusRequestId: number;
      readonly openIndex: number;
      readonly status: "open";
    };

export type WindowMenuBarEvent =
  | { readonly type: "close" }
  | { readonly index: number; readonly type: "focus-trigger" }
  | { readonly index: number; readonly type: "hover-trigger" }
  | {
      readonly delta: -1 | 1;
      readonly fromIndex: number;
      readonly openMoved: boolean;
      readonly type: "move-trigger";
    }
  | {
      readonly focusEdge: WindowMenuFocusEdge | null;
      readonly index: number;
      readonly type: "open-menu";
    }
  | { readonly index: number; readonly type: "toggle-trigger" };

export const INITIAL_WINDOW_MENU_BAR_STATE: WindowMenuBarState = {
  activeIndex: 0,
  status: "closed",
};

function clampMenuIndex(index: number, menuCount: number): number {
  if (menuCount <= 0) {
    return 0;
  }
  return Math.min(menuCount - 1, Math.max(0, index));
}

function nextFocusRequestId(state: WindowMenuBarState): number {
  return state.status === "open" ? state.focusRequestId + 1 : 1;
}

function openMenuState(
  state: WindowMenuBarState,
  index: number,
  focusEdge: WindowMenuFocusEdge | null,
): WindowMenuBarState {
  const focusRequestId =
    focusEdge !== null
      ? nextFocusRequestId(state)
      : state.status === "open"
        ? state.focusRequestId
        : 0;
  return {
    activeIndex: index,
    focusEdge,
    focusRequestId,
    openIndex: index,
    status: "open",
  };
}

/**
 * Pure transition function for `WindowMenuBar`. Keeps the open menu index,
 * active roving trigger index, and pending dropdown focus request in one closed
 * discriminated union so re-activating an already-open trigger still focuses
 * its requested edge item and mouse hover never inherits a stale focus request.
 */
export function transitionWindowMenuBar(
  state: WindowMenuBarState,
  event: WindowMenuBarEvent,
  menuCount: number,
): WindowMenuBarState {
  if (menuCount <= 0) {
    return INITIAL_WINDOW_MENU_BAR_STATE;
  }

  switch (event.type) {
    case "close":
      return {
        activeIndex: clampMenuIndex(state.activeIndex, menuCount),
        status: "closed",
      };

    case "focus-trigger": {
      const index = clampMenuIndex(event.index, menuCount);
      return state.status === "open"
        ? { ...state, activeIndex: index }
        : { activeIndex: index, status: "closed" };
    }

    case "hover-trigger":
      return state.status === "open"
        ? openMenuState(state, clampMenuIndex(event.index, menuCount), null)
        : state;

    case "toggle-trigger": {
      const index = clampMenuIndex(event.index, menuCount);
      return state.status === "open" && state.openIndex === index
        ? { activeIndex: index, status: "closed" }
        : openMenuState(state, index, null);
    }

    case "open-menu":
      return openMenuState(
        state,
        clampMenuIndex(event.index, menuCount),
        event.focusEdge,
      );

    case "move-trigger": {
      const nextIndex = (event.fromIndex + event.delta + menuCount) % menuCount;
      return event.openMoved
        ? openMenuState(state, nextIndex, "first")
        : { activeIndex: nextIndex, status: "closed" };
    }
  }
}
