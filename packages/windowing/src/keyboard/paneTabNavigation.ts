import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  canRestoreContentFocus,
  findActiveRovingItem,
  findTabbableElements,
  findVisibleNavRail,
  findVisiblePane,
  focusPaneTarget,
  isCompositeHeaderChrome,
  KEYBOARD_COMPOSITE_ATTR,
  KEYBOARD_PANE_RESIZER_ATTR,
  KEYBOARD_TAB_SCOPE_ATTR,
} from "./paneTargets";

export interface ContentFocusTargetRef {
  current: HTMLElement | null;
}

export function consumeKeyEvent(event: ReactKeyboardEvent<HTMLElement>): true {
  event.preventDefault();
  event.stopPropagation();
  return true;
}

export function focusPaneOnEvent(
  event: ReactKeyboardEvent<HTMLElement>,
  pane: HTMLElement | null,
): boolean {
  return pane && focusPaneTarget(pane) ? consumeKeyEvent(event) : false;
}

function isTabScopedEditorTarget(target: HTMLElement): boolean {
  return target.closest(`form, [${KEYBOARD_TAB_SCOPE_ATTR}="true"]`) !== null;
}

function rememberContentTarget(
  content: HTMLElement,
  target: HTMLElement,
  lastContentTargetRef: ContentFocusTargetRef | undefined,
): void {
  if (!lastContentTargetRef) {
    return;
  }
  lastContentTargetRef.current =
    target !== content && target.tabIndex >= 0 ? target : null;
}

/**
 * Focus the last remembered control inside `content` when it is still usable,
 * otherwise fall back to `focusPaneTarget(content)`.
 */
function focusContentOrRemembered(
  content: HTMLElement,
  lastContentTargetRef: ContentFocusTargetRef | undefined,
): boolean {
  const remembered = lastContentTargetRef?.current ?? null;
  if (remembered && canRestoreContentFocus(content, remembered)) {
    remembered.focus();
    return true;
  }
  if (lastContentTargetRef) {
    lastContentTargetRef.current = null;
  }
  return focusPaneTarget(content);
}

function focusContentOnEvent(
  event: ReactKeyboardEvent<HTMLElement>,
  content: HTMLElement,
  lastContentTargetRef: ContentFocusTargetRef | undefined,
): boolean {
  return focusContentOrRemembered(content, lastContentTargetRef)
    ? consumeKeyEvent(event)
    : false;
}

function focusSidebarFallback(
  event: ReactKeyboardEvent<HTMLElement>,
  sidebar: HTMLElement | null,
): boolean {
  return focusPaneOnEvent(event, sidebar);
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

function findProgrammaticNeighbor(
  tabbables: ReadonlyArray<HTMLElement>,
  scope: HTMLElement,
  target: HTMLElement,
  shiftKey: boolean,
): HTMLElement | null {
  if (shiftKey) {
    let previous: HTMLElement | null = null;
    for (const candidate of tabbables) {
      if (
        target !== scope &&
        (target.compareDocumentPosition(candidate) &
          Node.DOCUMENT_POSITION_PRECEDING) !==
          0
      ) {
        previous = candidate;
      }
    }
    return previous;
  }
  return (
    tabbables.find(
      (candidate) =>
        target === scope ||
        (target.compareDocumentPosition(candidate) &
          (Node.DOCUMENT_POSITION_FOLLOWING |
            Node.DOCUMENT_POSITION_CONTAINED_BY)) !==
          0,
    ) ?? null
  );
}

function handleProgrammaticContentTab(params: {
  content: HTMLElement;
  event: ReactKeyboardEvent<HTMLElement>;
  flowTabbables: HTMLElement[];
  sidebar: HTMLElement | null;
  target: HTMLElement;
}): boolean {
  const { content, event, flowTabbables, sidebar, target } = params;
  const neighbor = findProgrammaticNeighbor(
    flowTabbables,
    content,
    target,
    event.shiftKey,
  );
  if (neighbor) {
    neighbor.focus();
    return consumeKeyEvent(event);
  }
  return event.shiftKey ? focusSidebarFallback(event, sidebar) : false;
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
  return composite && target !== composite && !isTabScopedEditorTarget(target)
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

function handleContentTab(
  event: ReactKeyboardEvent<HTMLElement>,
  root: HTMLElement,
  content: HTMLElement,
  sidebar: HTMLElement | null,
  target: HTMLElement,
): boolean {
  const allTabbables = findTabbableElements(content);
  const flowTabbables = allTabbables.filter(
    (element) => !isCompositeHeaderChrome(element),
  );
  const effectiveTarget = resolveEffectiveContentTarget(content, target);
  if (!effectiveTarget) {
    return handleProgrammaticContentTab({
      content,
      event,
      flowTabbables,
      sidebar,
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
  // Never wrap forward Tab from the end of content back into sidebar in
  // non-pinned modes: keep footers, taskbars, and sibling windows reachable.
  if (!event.shiftKey) {
    return false;
  }
  if (sidebar) {
    return focusSidebarFallback(event, sidebar);
  }
  return allIndex > 0 ? focusPrecedingHostChrome(event, root, content) : false;
}

function handlePinnedNavRailContentTab(params: {
  content: HTMLElement;
  event: ReactKeyboardEvent<HTMLElement>;
  lastContentTargetRef: ContentFocusTargetRef | undefined;
  navRail: HTMLElement;
  root: HTMLElement;
  target: HTMLElement;
}): boolean {
  const { content, event, lastContentTargetRef, navRail, root, target } =
    params;
  if (isCompositeHeaderChrome(target)) {
    return false;
  }
  if (isTabScopedEditorTarget(target)) {
    const handled = handleContentTab(event, root, content, navRail, target);
    if (handled && navRail.contains(root.ownerDocument.activeElement)) {
      rememberContentTarget(content, target, lastContentTargetRef);
    }
    return handled;
  }
  rememberContentTarget(content, target, lastContentTargetRef);
  return focusPaneOnEvent(event, navRail);
}

/**
 * In tablet routed mode with a pinned (expanded) left navigation drawer, `Tab`
 * and `Shift+Tab` bounce directly back and forth between the left drawer and
 * the main right content pane. Inline forms, marked multi-field editors,
 * composite header chrome, modals/menus, and surrounding shell chrome stay
 * untrapped.
 */
function handlePinnedNavRailTab(params: {
  content: HTMLElement;
  event: ReactKeyboardEvent<HTMLElement>;
  lastContentTargetRef: ContentFocusTargetRef | undefined;
  navRail: HTMLElement;
  root: HTMLElement;
  sidebar: HTMLElement | null;
  target: HTMLElement;
}): boolean {
  const {
    content,
    event,
    lastContentTargetRef,
    navRail,
    root,
    sidebar,
    target,
  } = params;

  if (navRail.contains(target)) {
    return focusContentOnEvent(event, content, lastContentTargetRef);
  }
  if (content.contains(target)) {
    return handlePinnedNavRailContentTab({
      content,
      event,
      lastContentTargetRef,
      navRail,
      root,
      target,
    });
  }
  if (sidebar?.contains(target)) {
    return event.shiftKey
      ? focusPaneOnEvent(event, navRail)
      : focusContentOnEvent(event, content, lastContentTargetRef);
  }
  if (target.matches(`[${KEYBOARD_PANE_RESIZER_ATTR}="true"]`)) {
    return event.shiftKey
      ? focusPaneOnEvent(event, sidebar ?? navRail)
      : focusContentOnEvent(event, content, lastContentTargetRef);
  }
  if (target === root) {
    return event.shiftKey
      ? focusContentOnEvent(event, content, lastContentTargetRef)
      : focusPaneOnEvent(event, navRail);
  }
  // Leave surrounding host chrome (rail collapse/move buttons, app bar,
  // taskbar) on native Tab so chrome remains reachable and never traps focus.
  return false;
}

export function handleTabPaneSwitch(
  event: ReactKeyboardEvent<HTMLElement>,
  root: HTMLElement,
  lastContentTargetRef?: ContentFocusTargetRef | undefined,
): boolean {
  const target = event.target;
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const navRail = findVisibleNavRail(root);
  const sidebar = findVisiblePane(root, "sidebar");
  const content = findVisiblePane(root, "content");

  if (navRail && content) {
    return handlePinnedNavRailTab({
      content,
      event,
      lastContentTargetRef,
      navRail,
      root,
      sidebar,
      target,
    });
  }
  if (target.matches(`[${KEYBOARD_PANE_RESIZER_ATTR}="true"]`)) {
    return focusPaneOnEvent(event, event.shiftKey ? sidebar : content);
  }
  if (target === root && !event.shiftKey) {
    return focusPaneOnEvent(event, sidebar ?? content);
  }
  if (sidebar?.contains(target) && !event.shiftKey && content) {
    return handleSidebarForwardTab(event, sidebar, content, target);
  }
  return content?.contains(target)
    ? handleContentTab(event, root, content, sidebar, target)
    : false;
}
