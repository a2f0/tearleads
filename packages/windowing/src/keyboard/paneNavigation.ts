import type { KeyboardEvent as ReactKeyboardEvent } from "react";

export type KeyboardPaneKind = "content" | "sidebar";

export const KEYBOARD_PANE_HOST_ATTR = "data-keyboard-pane-host";
export const KEYBOARD_PANE_ATTR = "data-keyboard-pane";
export const KEYBOARD_PANE_PRIMARY_ATTR = "data-keyboard-pane-primary";
export const KEYBOARD_COMPOSITE_ATTR = "data-keyboard-composite";
export const KEYBOARD_ITEM_ATTR = "data-keyboard-item-key";

const TABBABLE_SELECTOR = [
  "a[href]",
  "button:not(:disabled)",
  "input:not(:disabled):not([type='hidden'])",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

const EDITABLE_INPUT_TYPES = new Set([
  "date",
  "datetime-local",
  "email",
  "month",
  "number",
  "password",
  "search",
  "tel",
  "text",
  "time",
  "url",
  "week",
]);

function consumeKeyEvent(event: ReactKeyboardEvent<HTMLElement>): true {
  event.preventDefault();
  event.stopPropagation();
  return true;
}

/**
 * True when keyboard events belong to text entry or a native select control, so
 * navigation shortcuts (like Alt+ArrowLeft) must not interfere with editing.
 */
export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  if (
    target.isContentEditable ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  ) {
    return true;
  }
  if (target instanceof HTMLInputElement) {
    return EDITABLE_INPUT_TYPES.has(target.type.toLowerCase());
  }
  return target.closest("[contenteditable='true'], [role='textbox']") !== null;
}

function isModalOrMenuTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('[role="dialog"], [role="alertdialog"], [role="menu"]') !==
      null
  );
}

function isHiddenOrInert(element: HTMLElement): boolean {
  return (
    Boolean(element.hidden) ||
    element.closest("[hidden], [inert], [aria-hidden='true']") !== null
  );
}

/** Visible, enabled elements reachable by Tab inside `container`, in DOM order. */
export function findTabbableElements(container: HTMLElement): HTMLElement[] {
  const candidates = container.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR);
  const hostDialog = container.closest('[role="dialog"], [role="alertdialog"]');
  const results: HTMLElement[] = [];
  for (const element of candidates) {
    if (element.tabIndex < 0 || isHiddenOrInert(element)) {
      continue;
    }
    if (
      element.closest('[role="dialog"], [role="alertdialog"]') !== hostDialog
    ) {
      continue;
    }
    results.push(element);
  }
  return results;
}

function findActiveRovingItem(container: HTMLElement): HTMLElement | null {
  const active = container.querySelector<HTMLElement>(
    `[${KEYBOARD_ITEM_ATTR}][tabindex="0"]:not(:disabled)`,
  );
  return active && !isHiddenOrInert(active) ? active : null;
}

/**
 * Focus the preferred interactive control inside a pane: its marked primary
 * composite (e.g. a folder's item list or table), else its first tabbable
 * control, else the pane container itself when programmatically focusable.
 */
export function focusPaneTarget(pane: HTMLElement): boolean {
  const primaries = pane.querySelectorAll<HTMLElement>(
    `[${KEYBOARD_PANE_PRIMARY_ATTR}="true"]`,
  );
  for (const primary of primaries) {
    if (isHiddenOrInert(primary)) {
      continue;
    }
    const activeItem = findActiveRovingItem(primary);
    if (activeItem) {
      activeItem.focus();
      return true;
    }
    if (primary.tabIndex >= 0 && !primary.matches(":disabled")) {
      primary.focus();
      return true;
    }
    const primaryTarget = findTabbableElements(primary)[0];
    if (primaryTarget) {
      primaryTarget.focus();
      return true;
    }
  }

  const firstTabbable = findTabbableElements(pane)[0];
  if (firstTabbable) {
    firstTabbable.focus();
    return true;
  }

  if (pane.tabIndex >= -1) {
    pane.focus();
    return true;
  }

  return false;
}

function findVisiblePane(
  root: HTMLElement,
  kind: KeyboardPaneKind,
): HTMLElement | null {
  const panes = root.querySelectorAll<HTMLElement>(
    `[${KEYBOARD_PANE_ATTR}="${kind}"]`,
  );
  for (const pane of panes) {
    if (
      !isHiddenOrInert(pane) &&
      pane.closest('[role="dialog"], [role="alertdialog"]') === null
    ) {
      return pane;
    }
  }
  return null;
}

function findVisiblePanes(root: HTMLElement): HTMLElement[] {
  const panes: HTMLElement[] = [];
  const sidebar = findVisiblePane(root, "sidebar");
  const content = findVisiblePane(root, "content");
  if (sidebar) panes.push(sidebar);
  if (content) panes.push(content);
  return panes;
}

/**
 * Focus the named sibling pane ("sidebar" or "content") within the same window
 * or routed shell host as `from`.
 */
export function focusSiblingPane(
  from: HTMLElement | null,
  target: KeyboardPaneKind,
): boolean {
  const host = from?.closest<HTMLElement>(
    `[${KEYBOARD_PANE_HOST_ATTR}="true"]`,
  );
  if (!host) {
    return false;
  }
  const pane = findVisiblePane(host, target);
  return pane ? focusPaneTarget(pane) : false;
}

/**
 * Dispatches a bubbling, cancelable `contextmenu` event with zero coordinates
 * on `element`, matching the native ContextMenu key so `useContextMenuState`
 * anchors the popup menu to the focused row or control.
 */
export function triggerKeyboardContextMenu(element: HTMLElement): boolean {
  const contextEvent = new MouseEvent("contextmenu", {
    bubbles: true,
    cancelable: true,
    clientX: 0,
    clientY: 0,
  });
  element.dispatchEvent(contextEvent);
  return contextEvent.defaultPrevented;
}

function hasTabbableAfterComposite(
  pane: HTMLElement,
  composite: HTMLElement,
): boolean {
  const tabbables = findTabbableElements(pane);
  let lastInside = -1;
  for (let index = 0; index < tabbables.length; index += 1) {
    const item = tabbables[index];
    if (item && composite.contains(item)) {
      lastInside = index;
    }
  }
  return lastInside >= 0 && lastInside < tabbables.length - 1;
}

function findEditableBeforeComposite(
  pane: HTMLElement,
  composite: HTMLElement,
): HTMLElement | null {
  const tabbables = findTabbableElements(pane);
  let lastEditableBefore: HTMLElement | null = null;
  for (const element of tabbables) {
    if (composite.contains(element)) {
      break;
    }
    if (isEditableKeyboardTarget(element)) {
      lastEditableBefore = element;
    }
  }
  return lastEditableBefore;
}

function handleSidebarForwardTab(
  event: ReactKeyboardEvent<HTMLElement>,
  sidebar: HTMLElement,
  content: HTMLElement,
  target: HTMLElement,
): boolean {
  const insideComposite =
    target.closest(`[${KEYBOARD_COMPOSITE_ATTR}="true"]`) !== null;
  const sidebarTabbables = findTabbableElements(sidebar);
  const isLastInSidebar =
    sidebarTabbables.length === 0 ||
    sidebarTabbables[sidebarTabbables.length - 1] === target;
  return (insideComposite || isLastInSidebar) && focusPaneTarget(content)
    ? consumeKeyEvent(event)
    : false;
}

function handleContentForwardTab(
  event: ReactKeyboardEvent<HTMLElement>,
  content: HTMLElement,
  sidebar: HTMLElement | null,
  target: HTMLElement,
): boolean {
  const primaryComposite = target.closest<HTMLElement>(
    `[${KEYBOARD_PANE_PRIMARY_ATTR}="true"][${KEYBOARD_COMPOSITE_ATTR}="true"]`,
  );
  if (!primaryComposite && isEditableKeyboardTarget(target)) {
    const contentPrimary = content.querySelector<HTMLElement>(
      `[${KEYBOARD_PANE_PRIMARY_ATTR}="true"][${KEYBOARD_COMPOSITE_ATTR}="true"]`,
    );
    const activeItem =
      contentPrimary &&
      !isHiddenOrInert(contentPrimary) &&
      findEditableBeforeComposite(content, contentPrimary) === target
        ? findActiveRovingItem(contentPrimary)
        : null;
    if (activeItem) {
      activeItem.focus();
      return consumeKeyEvent(event);
    }
    return false;
  }

  const isPrimaryRovingItem =
    primaryComposite !== null &&
    (target.closest(`[${KEYBOARD_ITEM_ATTR}]`) !== null ||
      !primaryComposite.querySelector(`[${KEYBOARD_ITEM_ATTR}]`));
  if (
    sidebar &&
    primaryComposite &&
    isPrimaryRovingItem &&
    !hasTabbableAfterComposite(content, primaryComposite) &&
    focusPaneTarget(sidebar)
  ) {
    return consumeKeyEvent(event);
  }
  return false;
}

function handleContentBackwardTab(
  event: ReactKeyboardEvent<HTMLElement>,
  content: HTMLElement,
  sidebar: HTMLElement | null,
  target: HTMLElement,
): boolean {
  const primaryComposite = target.closest<HTMLElement>(
    `[${KEYBOARD_PANE_PRIMARY_ATTR}="true"][${KEYBOARD_COMPOSITE_ATTR}="true"]`,
  );
  const isPrimaryRovingItem =
    primaryComposite !== null &&
    target.closest(`[${KEYBOARD_ITEM_ATTR}]`) !== null;
  if (primaryComposite && isPrimaryRovingItem) {
    const leadingEditable = findEditableBeforeComposite(
      content,
      primaryComposite,
    );
    if (leadingEditable) {
      leadingEditable.focus();
      return consumeKeyEvent(event);
    }
    return sidebar && focusPaneTarget(sidebar) ? consumeKeyEvent(event) : false;
  }

  if (!sidebar) {
    return false;
  }
  const contentTabbables = findTabbableElements(content);
  const isFirstInContent =
    target === content ||
    target.tabIndex < 0 ||
    contentTabbables.length === 0 ||
    contentTabbables[0] === target;
  return isFirstInContent && focusPaneTarget(sidebar)
    ? consumeKeyEvent(event)
    : false;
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

  if (target === root && !event.shiftKey) {
    const entryPane = sidebar ?? content;
    return entryPane && focusPaneTarget(entryPane)
      ? consumeKeyEvent(event)
      : false;
  }
  if (sidebar?.contains(target) && !event.shiftKey && content) {
    return handleSidebarForwardTab(event, sidebar, content, target);
  }
  if (content?.contains(target)) {
    return event.shiftKey
      ? handleContentBackwardTab(event, content, sidebar, target)
      : handleContentForwardTab(event, content, sidebar, target);
  }
  return false;
}

function handleAltHistoryShortcut(
  event: ReactKeyboardEvent<HTMLElement>,
  options: {
    canGoBack?: boolean | undefined;
    canGoForward?: boolean | undefined;
    onGoBack?: (() => void) | undefined;
    onGoForward?: (() => void) | undefined;
  },
): void {
  if (event.shiftKey || isEditableKeyboardTarget(event.target)) {
    return;
  }
  if (event.key === "ArrowLeft" && options.canGoBack && options.onGoBack) {
    consumeKeyEvent(event);
    options.onGoBack();
    return;
  }
  if (
    event.key === "ArrowRight" &&
    options.canGoForward &&
    options.onGoForward
  ) {
    consumeKeyEvent(event);
    options.onGoForward();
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
 * - `Tab` / `Shift+Tab` glides cleanly between sidebar and content panes
 *   without snagging on resize separators or walking every row/header control.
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
    isModalOrMenuTarget(event.target)
  ) {
    return;
  }
  if (event.altKey) {
    handleAltHistoryShortcut(event, options);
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
