export type KeyboardPaneKind = "content" | "sidebar";

export const KEYBOARD_PANE_HOST_ATTR = "data-keyboard-pane-host";
export const KEYBOARD_PANE_ATTR = "data-keyboard-pane";
export const KEYBOARD_NAV_RAIL_ATTR = "data-keyboard-nav-rail";
export const KEYBOARD_PANE_PRIMARY_ATTR = "data-keyboard-pane-primary";
export const KEYBOARD_PANE_RESIZER_ATTR = "data-keyboard-pane-resizer";
export const KEYBOARD_TAB_SCOPE_ATTR = "data-keyboard-tab-scope";
export const KEYBOARD_COMPOSITE_ATTR = "data-keyboard-composite";
export const KEYBOARD_COMPOSITE_HEADER_ATTR = "data-keyboard-composite-header";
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

const HORIZONTAL_ARROW_INPUT_TYPES = new Set(["color", "radio", "range"]);

const HORIZONTAL_ARROW_CONTROL_SELECTOR = [
  "form",
  `[${KEYBOARD_TAB_SCOPE_ATTR}='true']`,
  "[aria-orientation='horizontal']",
  "[role='combobox']",
  "[role='grid']",
  "[role='listbox']",
  "[role='menubar']",
  "[role='menuitem']",
  "[role='menuitemcheckbox']",
  "[role='menuitemradio']",
  "[role='option']",
  "[role='radio']",
  "[role='radiogroup']",
  "[role='separator']",
  "[role='slider']",
  "[role='spinbutton']",
  "[role='tab']",
  "[role='tablist']",
  "[role='toolbar']",
  "[role='tree']",
  "[role='treegrid']",
  ".routed-pane-sheet",
].join(", ");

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

/**
 * True when unmodified `ArrowLeft` / `ArrowRight` belong to the focused
 * control (text entry, sliders, radio groups, tabs, toolbars, menus, grids,
 * trees, resize separators, media elements, or the bottom launcher sheet), so
 * plain arrow history navigation must leave the key alone.
 */
export function shouldPreserveHorizontalArrowKey(
  target: EventTarget | null,
): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  if (isEditableKeyboardTarget(target)) {
    return true;
  }
  if (
    target instanceof HTMLInputElement &&
    HORIZONTAL_ARROW_INPUT_TYPES.has(target.type.toLowerCase())
  ) {
    return true;
  }
  if (
    target instanceof HTMLAudioElement ||
    target instanceof HTMLVideoElement ||
    target instanceof HTMLHRElement
  ) {
    return true;
  }
  return target.closest(HORIZONTAL_ARROW_CONTROL_SELECTOR) !== null;
}

export function isModalOrMenuTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest(
      '[role="dialog"], [role="alertdialog"], [role="menu"], .menu',
    ) !== null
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

export function isCompositeHeaderChrome(element: HTMLElement): boolean {
  if (element.closest(`[${KEYBOARD_COMPOSITE_HEADER_ATTR}="true"]`) !== null) {
    return true;
  }
  const thead = element.closest("thead");
  return (
    thead !== null &&
    thead.closest(`[${KEYBOARD_COMPOSITE_ATTR}="true"]`) !== null
  );
}

export function findActiveRovingItem(
  container: HTMLElement,
): HTMLElement | null {
  const candidates = container.querySelectorAll<HTMLElement>(
    `[${KEYBOARD_ITEM_ATTR}][tabindex="0"]:not(:disabled)`,
  );
  for (const candidate of candidates) {
    if (!isHiddenOrInert(candidate)) {
      return candidate;
    }
  }
  return null;
}

function findVisiblePrimaryComposites(pane: HTMLElement): HTMLElement[] {
  const hostDialog = pane.closest('[role="dialog"], [role="alertdialog"]');
  const primaries = pane.querySelectorAll<HTMLElement>(
    `[${KEYBOARD_PANE_PRIMARY_ATTR}="true"]`,
  );
  const results: HTMLElement[] = [];
  for (const primary of primaries) {
    if (
      !isHiddenOrInert(primary) &&
      primary.closest('[role="dialog"], [role="alertdialog"]') === hostDialog
    ) {
      results.push(primary);
    }
  }
  return results;
}

function findNavRailLinks(navRail: HTMLElement): HTMLElement[] {
  const hostDialog = navRail.closest('[role="dialog"], [role="alertdialog"]');
  const links = navRail.querySelectorAll<HTMLElement>("a[href]");
  const results: HTMLElement[] = [];
  for (const link of links) {
    if (
      !isHiddenOrInert(link) &&
      link.closest('[role="dialog"], [role="alertdialog"]') === hostDialog
    ) {
      results.push(link);
    }
  }
  return results;
}

/**
 * Focus the preferred app link inside a pinned tablet navigation rail: the
 * active roving tab stop (`tabIndex >= 0`), else the active route link
 * (`aria-current="page"`), else the first visible link.
 */
function focusNavRailTarget(navRail: HTMLElement): boolean {
  const links = findNavRailLinks(navRail);
  const preferred =
    links.find((link) => link.tabIndex >= 0) ??
    links.find((link) => link.getAttribute("aria-current") === "page") ??
    links[0];
  if (!preferred) {
    return false;
  }
  preferred.focus();
  return true;
}

/**
 * Focus the preferred interactive control inside a pane: its marked primary
 * composite (e.g. a folder's item list or table), else its first tabbable
 * control, else the pane container itself when programmatically focusable.
 */
export function focusPaneTarget(pane: HTMLElement): boolean {
  if (pane.matches(`[${KEYBOARD_NAV_RAIL_ATTR}="true"]`)) {
    return focusNavRailTarget(pane);
  }

  for (const primary of findVisiblePrimaryComposites(pane)) {
    const activeItem = findActiveRovingItem(primary);
    if (activeItem) {
      activeItem.focus();
      return true;
    }
    if (primary.tabIndex >= 0 && !primary.matches(":disabled")) {
      primary.focus();
      return true;
    }
    const primaryTarget = findTabbableElements(primary).find(
      (element) => !isCompositeHeaderChrome(element),
    );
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

  if (pane.hasAttribute("tabindex") || pane.tabIndex >= 0) {
    pane.focus();
    return true;
  }

  return false;
}

export function findVisibleNavRail(root: HTMLElement): HTMLElement | null {
  const rails = root.querySelectorAll<HTMLElement>(
    `[${KEYBOARD_NAV_RAIL_ATTR}="true"]`,
  );
  for (const rail of rails) {
    if (
      !isHiddenOrInert(rail) &&
      rail.closest('[role="dialog"], [role="alertdialog"]') === null &&
      findNavRailLinks(rail).length > 0
    ) {
      return rail;
    }
  }
  return null;
}

export function findVisiblePane(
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

export function findVisiblePanes(root: HTMLElement): HTMLElement[] {
  const panes: HTMLElement[] = [];
  const navRail = findVisibleNavRail(root);
  const sidebar = findVisiblePane(root, "sidebar");
  const content = findVisiblePane(root, "content");
  if (navRail) panes.push(navRail);
  if (sidebar) panes.push(sidebar);
  if (content) panes.push(content);
  return panes;
}

export function findVisiblePaneResizer(root: HTMLElement): HTMLElement | null {
  const resizers = root.querySelectorAll<HTMLElement>(
    `[${KEYBOARD_PANE_RESIZER_ATTR}="true"]`,
  );
  for (const resizer of resizers) {
    if (
      !isHiddenOrInert(resizer) &&
      resizer.closest('[role="dialog"], [role="alertdialog"]') === null
    ) {
      return resizer;
    }
  }
  return null;
}

/**
 * Focus the named sibling pane ("sidebar" or "content") within the same window
 * or routed shell host as `from`.
 */
export function focusSiblingPane(
  from: HTMLElement | null,
  target: KeyboardPaneKind,
): boolean {
  if (
    !from ||
    isModalOrMenuTarget(from) ||
    from.closest(`[${KEYBOARD_PANE_ATTR}]`) === null
  ) {
    return false;
  }
  const host = from.closest<HTMLElement>(`[${KEYBOARD_PANE_HOST_ATTR}="true"]`);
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
