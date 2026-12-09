import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  findActiveRovingItem,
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
  type KeyboardPaneKind,
  triggerKeyboardContextMenu,
} from "./paneTargets";

function consumeKeyEvent(event: ReactKeyboardEvent<HTMLElement>): true {
  event.preventDefault();
  event.stopPropagation();
  return true;
}

function focusNeighborSkippingHeaderChrome(
  event: ReactKeyboardEvent<HTMLElement>,
  allTabbables: HTMLElement[],
  currentAllIndex: number,
  neighbor: HTMLElement,
  direction: -1 | 1,
): boolean {
  if (allTabbables[currentAllIndex + direction] === neighbor) {
    return false;
  }
  neighbor.focus();
  return consumeKeyEvent(event);
}

type ScopedTabOutcome = "boundary" | "handled" | "native";

function isEditableFormField(element: HTMLElement): boolean {
  if (isCompositeHeaderChrome(element)) {
    return false;
  }
  if (
    element instanceof HTMLInputElement &&
    element.type.toLowerCase() === "search"
  ) {
    return false;
  }
  return isEditableKeyboardTarget(element);
}

function advanceWithinScopedTabOrder(
  event: ReactKeyboardEvent<HTMLElement>,
  scope: HTMLElement,
  target: HTMLElement,
  filter?: (element: HTMLElement) => boolean,
): ScopedTabOutcome {
  const allTabbables = findTabbableElements(scope);
  const scopedTabbables = filter ? allTabbables.filter(filter) : allTabbables;
  const currentIndex = scopedTabbables.indexOf(target);
  if (currentIndex < 0) {
    return "boundary";
  }
  const direction: -1 | 1 = event.shiftKey ? -1 : 1;
  const neighbor = scopedTabbables[currentIndex + direction];
  if (!neighbor) {
    return "boundary";
  }
  const allIndex = allTabbables.indexOf(target);
  if (allTabbables[allIndex + direction] === neighbor) {
    return "native";
  }
  neighbor.focus();
  return consumeKeyEvent(event) ? "handled" : "boundary";
}

function handleProgrammaticSinglePaneTab(params: {
  content: HTMLElement;
  event: ReactKeyboardEvent<HTMLElement>;
  flowTabbables: HTMLElement[];
  target: HTMLElement;
}): boolean {
  const { content, event, flowTabbables, target } = params;
  if (event.shiftKey) {
    let previous: HTMLElement | null = null;
    for (const candidate of flowTabbables) {
      if (
        target !== content &&
        (target.compareDocumentPosition(candidate) &
          Node.DOCUMENT_POSITION_PRECEDING) !==
          0
      ) {
        previous = candidate;
      }
    }
    if (previous) {
      previous.focus();
      return consumeKeyEvent(event);
    }
    return false;
  }
  const following = flowTabbables.find(
    (candidate) =>
      target === content ||
      (target.compareDocumentPosition(candidate) &
        (Node.DOCUMENT_POSITION_FOLLOWING |
          Node.DOCUMENT_POSITION_CONTAINED_BY)) !==
        0,
  );
  if (following) {
    following.focus();
    return consumeKeyEvent(event);
  }
  return false;
}

function resolveEffectiveContentTarget(
  content: HTMLElement,
  target: HTMLElement,
): HTMLElement | null {
  if (target === content) {
    return null;
  }
  if (target.tabIndex >= 0) {
    return target;
  }
  const composite = target.closest<HTMLElement>(
    `[${KEYBOARD_COMPOSITE_ATTR}="true"]`,
  );
  return composite && target !== composite
    ? findActiveRovingItem(composite)
    : null;
}

function focusPrecedingHostChrome(
  event: ReactKeyboardEvent<HTMLElement>,
  root: HTMLElement,
  content: HTMLElement,
): boolean {
  let preceding: HTMLElement | null = null;
  for (const candidate of findTabbableElements(root)) {
    if (
      !content.contains(candidate) &&
      (content.compareDocumentPosition(candidate) &
        Node.DOCUMENT_POSITION_PRECEDING) !==
        0
    ) {
      preceding = candidate;
    }
  }
  if (!preceding) {
    return false;
  }
  preceding.focus();
  return consumeKeyEvent(event);
}

function handleSinglePaneContentTab(
  event: ReactKeyboardEvent<HTMLElement>,
  root: HTMLElement,
  content: HTMLElement,
  target: HTMLElement,
): boolean {
  const allTabbables = findTabbableElements(content);
  const flowTabbables = allTabbables.filter(
    (element) => !isCompositeHeaderChrome(element),
  );
  const effectiveTarget = resolveEffectiveContentTarget(content, target);
  if (!effectiveTarget) {
    return handleProgrammaticSinglePaneTab({
      content,
      event,
      flowTabbables,
      target,
    });
  }

  const flowIndex = flowTabbables.indexOf(effectiveTarget);
  if (flowIndex < 0) {
    // Focus is inside table/grid header chrome; keep native Tab traversal.
    return false;
  }
  const allIndex = allTabbables.indexOf(effectiveTarget);
  const direction: -1 | 1 = event.shiftKey ? -1 : 1;
  const neighbor = flowTabbables[flowIndex + direction];
  if (neighbor) {
    return focusNeighborSkippingHeaderChrome(
      event,
      allTabbables,
      allIndex,
      neighbor,
      direction,
    );
  }
  if (!event.shiftKey) {
    return false;
  }
  return allIndex > 0 ? focusPrecedingHostChrome(event, root, content) : false;
}

function focusPaneOnEvent(
  event: ReactKeyboardEvent<HTMLElement>,
  pane: HTMLElement | null,
): boolean {
  return pane && focusPaneTarget(pane) ? consumeKeyEvent(event) : false;
}

function handleTwoPaneContentTab(
  event: ReactKeyboardEvent<HTMLElement>,
  content: HTMLElement,
  sidebar: HTMLElement,
  target: HTMLElement,
): boolean {
  const form = target.closest<HTMLFormElement>("form");
  if (form && content.contains(form)) {
    const outcome = advanceWithinScopedTabOrder(event, form, target);
    if (outcome !== "boundary") {
      return outcome === "handled";
    }
  } else if (isEditableFormField(target)) {
    const outcome = advanceWithinScopedTabOrder(
      event,
      content,
      target,
      isEditableFormField,
    );
    if (outcome !== "boundary") {
      return outcome === "handled";
    }
  }
  return focusPaneOnEvent(event, sidebar);
}

function handleTwoPaneTab(
  event: ReactKeyboardEvent<HTMLElement>,
  sidebar: HTMLElement,
  content: HTMLElement,
  target: HTMLElement,
): boolean {
  if (target.matches(`[${KEYBOARD_PANE_RESIZER_ATTR}="true"]`)) {
    return focusPaneOnEvent(event, event.shiftKey ? sidebar : content);
  }
  if (sidebar.contains(target)) {
    return focusPaneOnEvent(event, content);
  }
  if (content.contains(target)) {
    return handleTwoPaneContentTab(event, content, sidebar, target);
  }
  // Focus sits on the host root or surrounding chrome (title bar, menu bar,
  // toolbar, rail, taskbar): enter the two-pane toggle loop directly.
  return focusPaneOnEvent(event, event.shiftKey ? content : sidebar);
}

function handleTabPaneSwitch(
  event: ReactKeyboardEvent<HTMLElement>,
  root: HTMLElement,
): boolean {
  const target = event.target;
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const sidebar = findVisiblePane(root, "sidebar");
  const content = findVisiblePane(root, "content");

  if (sidebar && content) {
    return handleTwoPaneTab(event, sidebar, content, target);
  }
  if (target.matches(`[${KEYBOARD_PANE_RESIZER_ATTR}="true"]`)) {
    return focusPaneOnEvent(event, event.shiftKey ? sidebar : content);
  }
  if (target === root && !event.shiftKey) {
    return focusPaneOnEvent(event, sidebar ?? content);
  }
  return content?.contains(target)
    ? handleSinglePaneContentTab(event, root, content, target)
    : false;
}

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

function handleAltHistoryNavigation(
  event: ReactKeyboardEvent<HTMLElement>,
  options: {
    canGoBack?: boolean | undefined;
    canGoForward?: boolean | undefined;
    onGoBack?: (() => void) | undefined;
    onGoForward?: (() => void) | undefined;
  },
): void {
  if (event.key === "ArrowLeft" && options.canGoBack && options.onGoBack) {
    consumeKeyEvent(event);
    options.onGoBack();
  } else if (
    event.key === "ArrowRight" &&
    options.canGoForward &&
    options.onGoForward
  ) {
    consumeKeyEvent(event);
    options.onGoForward();
  }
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
  handleAltHistoryNavigation(event, options);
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
 * - When both sidebar and content panes are visible, `Tab` / `Shift+Tab`
 *   toggles directly between the left (sidebar) and right (content) panes
 *   instead of stepping through surrounding chrome and secondary controls
 *   (while preserving field-to-field Tab inside multi-field forms and
 *   editable groups, toggling back to sidebar at form boundaries).
 * - In single-pane hosts, `Tab` / `Shift+Tab` walks content controls while
 *   skipping table/grid header chrome.
 * - `Alt+ArrowUp` enters table/grid header controls (sort, resize, columns) and
 *   `Escape` / `Alt+ArrowDown` returns to the active item.
 * - `Alt+Shift+ArrowLeft` / `Alt+Shift+ArrowRight` focuses the sidebar resize
 *   handle (`Escape` returns to the pane).
 * - `F6` / `Shift+F6` cycles between visible panes from anywhere in the host,
 *   including inside forms and document editors.
 * - `Alt+ArrowLeft` / `Alt+ArrowRight` trigger Back / Forward navigation when
 *   not inside an editable field.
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
  }
}
