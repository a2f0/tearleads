import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  consumeKeyEvent,
  focusPaneOnEvent,
  handleTabPaneSwitch,
} from "./paneTabNavigation";
import {
  findTabbableElements,
  findVisiblePane,
  findVisiblePaneResizer,
  findVisiblePanes,
  focusPaneTarget,
  isCompositeHeaderChrome,
  isEditableKeyboardTarget,
  isModalOrMenuTarget,
  KEYBOARD_COMPOSITE_ATTR,
  KEYBOARD_PANE_ATTR,
  KEYBOARD_PANE_RESIZER_ATTR,
  shouldPreserveHorizontalArrowKey,
} from "./paneTargets";

export {
  findTabbableElements,
  focusPaneTarget,
  focusSiblingPane,
  isEditableKeyboardTarget,
  KEYBOARD_COMPOSITE_ATTR,
  KEYBOARD_COMPOSITE_HEADER_ATTR,
  KEYBOARD_ITEM_ATTR,
  KEYBOARD_PANE_ATTR,
  KEYBOARD_PANE_HOST_ATTR,
  KEYBOARD_PANE_PRIMARY_ATTR,
  KEYBOARD_PANE_RESIZER_ATTR,
  KEYBOARD_TAB_SCOPE_ATTR,
  type KeyboardPaneKind,
  triggerKeyboardContextMenu,
} from "./paneTargets";

function focusCompositeHeaderControl(
  root: HTMLElement,
  target: HTMLElement,
): boolean {
  const composite = target.closest<HTMLElement>(
    `[${KEYBOARD_COMPOSITE_ATTR}="true"]`,
  );
  const thead = composite?.querySelector<HTMLElement>("thead") ?? null;
  const theadTarget = thead ? findTabbableElements(thead)[0] : undefined;
  if (theadTarget) {
    theadTarget.focus();
    return true;
  }
  const pane = target.closest<HTMLElement>(`[${KEYBOARD_PANE_ATTR}]`) ?? root;
  const firstHeader = findTabbableElements(pane).find((element) =>
    isCompositeHeaderChrome(element),
  );
  if (firstHeader) {
    firstHeader.focus();
    return true;
  }
  return false;
}

function handleHistoryNavigation(
  event: ReactKeyboardEvent<HTMLElement>,
  options: {
    canGoBack?: boolean | undefined;
    canGoForward?: boolean | undefined;
    onGoBack?: (() => void) | undefined;
    onGoForward?: (() => void) | undefined;
  },
): boolean {
  if (event.repeat) {
    return false;
  }
  if (event.key === "ArrowLeft" && options.canGoBack && options.onGoBack) {
    consumeKeyEvent(event);
    options.onGoBack();
    return true;
  }
  if (
    event.key === "ArrowRight" &&
    options.canGoForward &&
    options.onGoForward
  ) {
    consumeKeyEvent(event);
    options.onGoForward();
    return true;
  }
  return false;
}

function handleAltShiftShortcut(
  event: ReactKeyboardEvent<HTMLElement>,
  root: HTMLElement,
): void {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
    return;
  }
  const resizer = findVisiblePaneResizer(root);
  if (resizer) {
    consumeKeyEvent(event);
    resizer.focus();
  }
}

function handleAltShortcut(
  event: ReactKeyboardEvent<HTMLElement>,
  root: HTMLElement,
  options: {
    canGoBack?: boolean | undefined;
    canGoForward?: boolean | undefined;
    onGoBack?: (() => void) | undefined;
    onGoForward?: (() => void) | undefined;
  },
): void {
  const target = event.target;
  if (!(target instanceof HTMLElement) || isEditableKeyboardTarget(target)) {
    return;
  }
  if (event.shiftKey) {
    handleAltShiftShortcut(event, root);
    return;
  }
  if (event.key === "ArrowUp" && focusCompositeHeaderControl(root, target)) {
    consumeKeyEvent(event);
    return;
  }
  if (event.key === "ArrowDown" && isCompositeHeaderChrome(target)) {
    focusPaneOnEvent(
      event,
      target.closest<HTMLElement>(`[${KEYBOARD_PANE_ATTR}]`),
    );
    return;
  }
  handleHistoryNavigation(event, options);
}

function handleEscapeFromChrome(
  event: ReactKeyboardEvent<HTMLElement>,
  root: HTMLElement,
): void {
  const target = event.target;
  if (!(target instanceof HTMLElement)) {
    return;
  }
  if (isCompositeHeaderChrome(target)) {
    const pane = target.closest<HTMLElement>(`[${KEYBOARD_PANE_ATTR}]`);
    if (pane && focusPaneTarget(pane)) {
      consumeKeyEvent(event);
    }
    return;
  }
  if (target.matches(`[${KEYBOARD_PANE_RESIZER_ATTR}="true"]`)) {
    const pane =
      findVisiblePane(root, "sidebar") ?? findVisiblePane(root, "content");
    if (pane && focusPaneTarget(pane)) {
      consumeKeyEvent(event);
    }
  }
}

function handleF6PaneCycle(
  event: ReactKeyboardEvent<HTMLElement>,
  root: HTMLElement,
): void {
  const panes = findVisiblePanes(root);
  if (panes.length === 0) {
    return;
  }
  const target = event.target instanceof Node ? event.target : null;
  const currentIndex = target
    ? panes.findIndex((pane) => pane.contains(target))
    : -1;
  const nextIndex =
    currentIndex < 0
      ? event.shiftKey
        ? panes.length - 1
        : 0
      : (currentIndex + (event.shiftKey ? -1 : 1) + panes.length) %
        panes.length;
  const nextPane = panes[nextIndex];
  if (nextPane && focusPaneTarget(nextPane)) {
    consumeKeyEvent(event);
  }
}

/**
 * Window- and routed-shell-level keyboard navigation:
 * - In tablet routed mode when the left navigation drawer is pinned (expanded),
 *   `Tab` bounces back and forth between the left drawer and the main right
 *   content pane (skipping any internal app sidebar) while keeping every
 *   content control, inline `<form>`, `[data-keyboard-tab-scope="true"]`
 *   editor, and table/grid header entered via `Alt+ArrowUp` reachable, and
 *   allowing `Shift+Tab` from the left drawer to exit to surrounding shell
 *   chrome without trapping focus.
 * - Everywhere else (desktop windows, collapsed tablet rail, bottom launcher,
 *   and mobile), `Tab` / `Shift+Tab` glides cleanly between sidebar and content
 *   panes without snagging on resize separators or table/grid header chrome and
 *   without wrapping forward Tab back into the sidebar.
 * - `Alt+ArrowUp` enters table/grid header controls (sort, resize, columns) and
 *   `Escape` / `Alt+ArrowDown` returns to the active item.
 * - `Alt+Shift+ArrowLeft` / `Alt+Shift+ArrowRight` focuses the sidebar resize
 *   handle (`Escape` returns to the pane).
 * - `F6` / `Shift+F6` cycles between visible panes from anywhere in the host,
 *   including inside forms and document editors.
 * - `ArrowLeft` / `ArrowRight` (and `Alt+ArrowLeft` / `Alt+ArrowRight`) trigger
 *   Back / Forward navigation when not consumed by an editor or horizontal
 *   widget (such as a grid, folder tree, tab list, toolbar, slider, or radio
 *   group).
 */
export function handlePaneNavigationKeyDown(
  event: ReactKeyboardEvent<HTMLElement>,
  options: {
    canGoBack?: boolean | undefined;
    canGoForward?: boolean | undefined;
    onGoBack?: (() => void) | undefined;
    onGoForward?: (() => void) | undefined;
    root: HTMLElement | null;
  },
): void {
  if (
    event.defaultPrevented ||
    event.ctrlKey ||
    event.metaKey ||
    !options.root ||
    !(event.target instanceof Node) ||
    !options.root.contains(event.target) ||
    isModalOrMenuTarget(event.target)
  ) {
    return;
  }
  if (event.altKey) {
    handleAltShortcut(event, options.root, options);
    return;
  }
  if (event.key === "Escape" && !event.shiftKey) {
    handleEscapeFromChrome(event, options.root);
    return;
  }
  if (event.key === "F6") {
    handleF6PaneCycle(event, options.root);
    return;
  }
  if (event.key === "Tab") {
    handleTabPaneSwitch(event, options.root);
    return;
  }
  if (
    !event.shiftKey &&
    (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
    !shouldPreserveHorizontalArrowKey(event.target)
  ) {
    handleHistoryNavigation(event, options);
  }
}
