import type { SystemMonitorTabId } from "./routes";
import type { SystemMonitorMode } from "./systemMonitorMode";

/**
 * Where a pane shows its System Monitor.
 *
 * - `windowed`: in its window, while one is open.
 * - `pinned`: on the desktop, with no window.
 * - `pinned-closing`: on the desktop, while the window that is still open
 *   closes itself.
 */
export type SystemMonitorPlacement =
  | { readonly status: "pinned" }
  | { readonly status: "pinned-closing" }
  | { readonly status: "windowed" };

/**
 * - `pin-chosen`: the user pinned the monitor from its window.
 * - `window-chosen`: the user asked a menu for the window.
 * - `window-opened`: a window opened at `tab`, for a menu, a link, or the
 *   app's URL.
 * - `window-closed`: the window is gone.
 */
export type SystemMonitorPlacementEvent =
  | { readonly type: "pin-chosen" }
  | { readonly type: "window-chosen" }
  | { readonly tab: SystemMonitorTabId; readonly type: "window-opened" }
  | { readonly type: "window-closed" };

const PINNED: SystemMonitorPlacement = { status: "pinned" };
const PINNED_CLOSING: SystemMonitorPlacement = { status: "pinned-closing" };
const WINDOWED: SystemMonitorPlacement = { status: "windowed" };

/** Whether the pinned monitor, `SystemMonitorPinned`, shows what `tab` does. */
function isOnPinnedMonitor(tab: SystemMonitorTabId): boolean {
  switch (tab) {
    case "logs":
    case "status":
      return true;
    case "environment":
    case "feature-flags":
    case "requests":
    case "security":
    case "seed":
      return false;
  }
}

/**
 * The pane has one monitor. A window that opens while it is pinned closes if
 * the desktop shows the window's tab already, and takes the monitor over if
 * not, so that a link to such a tab always leads to it. The tab counts only
 * when the window opens: the user may pin the monitor from any tab.
 */
export function transitionSystemMonitorPlacement(
  state: SystemMonitorPlacement,
  event: SystemMonitorPlacementEvent,
): SystemMonitorPlacement {
  switch (event.type) {
    case "pin-chosen":
      return state.status === "windowed" ? PINNED_CLOSING : state;
    case "window-chosen":
      return state.status === "windowed" ? state : WINDOWED;
    case "window-opened":
      if (state.status === "windowed") return state;
      return isOnPinnedMonitor(event.tab) ? PINNED_CLOSING : WINDOWED;
    case "window-closed":
      return state.status === "pinned-closing" ? PINNED : state;
  }
}

/** The placement a pane starts with: no window is open yet. */
export function initialSystemMonitorPlacement(
  mode: SystemMonitorMode,
): SystemMonitorPlacement {
  return mode === "pinned" ? PINNED : WINDOWED;
}

/** The user's choice in `placement`, as it is stored for the next start. */
export function systemMonitorPlacementMode(
  placement: SystemMonitorPlacement,
): SystemMonitorMode {
  return placement.status === "windowed" ? "windowed" : "pinned";
}
