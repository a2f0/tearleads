import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import {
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

function handleProgrammaticPaneTab(params: {
  backwardTarget: HTMLElement | null;
  event: ReactKeyboardEvent<HTMLElement>;
  flowTabbables: HTMLElement[];
  forwardTarget: HTMLElement | null;
  pane: HTMLElement;
  target: HTMLElement;
}): boolean {
  const { backwardTarget, event, flowTabbables, forwardTarget, pane, target } =
    params;
  const neighbor = findProgrammaticNeighbor(
    flowTabbables,
    pane,
    target,
    event.shiftKey,
  );
  if (neighbor) {
    neighbor.focus();
    return consumeKeyEvent(event);
  }
  return event.shiftKey
    ? focusPaneOnEvent(event, backwardTarget)
    : focusPaneOnEvent(event, forwardTarget);
}

function resolveEffectivePaneTarget(
  pane: HTMLElement,
  target: HTMLElement,
): HTMLElement | null {
  if (target === pane) {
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
  pane: HTMLElement,
): boolean {
  let preceding: HTMLElement | null = null;
  for (const candidate of findTabbableElements(root)) {
    if (
      !pane.contains(candidate) &&
      (pane.compareDocumentPosition(candidate) &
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

function handlePaneFlowTab(params: {
  backwardTarget: HTMLElement | null;
  event: ReactKeyboardEvent<HTMLElement>;
  forwardTarget: HTMLElement | null;
  pane: HTMLElement;
  root: HTMLElement;
  target: HTMLElement;
}): boolean {
  const { backwardTarget, event, forwardTarget, pane, root, target } = params;
  const allTabbables = findTabbableElements(pane);
  const flowTabbables = allTabbables.filter(
    (element) => !isCompositeHeaderChrome(element),
  );
  const effectiveTarget = resolveEffectivePaneTarget(pane, target);
  if (!effectiveTarget) {
    return handleProgrammaticPaneTab({
      backwardTarget,
      event,
      flowTabbables,
      forwardTarget,
      pane,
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
    return focusPaneOnEvent(event, forwardTarget);
  }
  if (backwardTarget) {
    return focusPaneOnEvent(event, backwardTarget);
  }
  return allIndex > 0 ? focusPrecedingHostChrome(event, root, pane) : false;
}

function handlePinnedNavRailSidebarTab(params: {
  content: HTMLElement;
  event: ReactKeyboardEvent<HTMLElement>;
  navRail: HTMLElement;
  root: HTMLElement;
  sidebar: HTMLElement;
  target: HTMLElement;
}): boolean {
  const { content, event, navRail, root, sidebar, target } = params;
  if (isTabScopedEditorTarget(target)) {
    return handlePaneFlowTab({
      backwardTarget: navRail,
      event,
      forwardTarget: content,
      pane: sidebar,
      root,
      target,
    });
  }
  if (event.shiftKey) {
    const insideComposite =
      target.closest(`[${KEYBOARD_COMPOSITE_ATTR}="true"]`) !== null;
    const sidebarTabbables = findTabbableElements(sidebar);
    const isFirstInSidebar =
      sidebarTabbables.length === 0 || sidebarTabbables[0] === target;
    return insideComposite || isFirstInSidebar
      ? focusPaneOnEvent(event, navRail)
      : false;
  }
  return handleSidebarForwardTab(event, sidebar, content, target);
}

function handlePinnedNavRailContentTab(params: {
  content: HTMLElement;
  event: ReactKeyboardEvent<HTMLElement>;
  navRail: HTMLElement;
  root: HTMLElement;
  target: HTMLElement;
}): boolean {
  const { content, event, navRail, root, target } = params;
  if (isCompositeHeaderChrome(target)) {
    return false;
  }
  return handlePaneFlowTab({
    backwardTarget: navRail,
    event,
    forwardTarget: isTabScopedEditorTarget(target) ? null : navRail,
    pane: content,
    root,
    target,
  });
}

/**
 * In tablet routed mode with a pinned (expanded) left navigation drawer,
 * forward `Tab` bounces back and forth between the left drawer and the main
 * right content pane while keeping every control inside `content` (and inside
 * inline `<form>` / `[data-keyboard-tab-scope]` editors) reachable, and
 * `Shift+Tab` from the left drawer leaves the loop cleanly to surrounding
 * shell chrome (avoiding a WCAG 2.1.2 keyboard trap).
 */
function handlePinnedNavRailTab(params: {
  content: HTMLElement;
  event: ReactKeyboardEvent<HTMLElement>;
  navRail: HTMLElement;
  root: HTMLElement;
  sidebar: HTMLElement | null;
  target: HTMLElement;
}): boolean {
  const { content, event, navRail, root, sidebar, target } = params;

  if (navRail.contains(target)) {
    return event.shiftKey ? false : focusPaneOnEvent(event, content);
  }
  if (content.contains(target)) {
    return handlePinnedNavRailContentTab({
      content,
      event,
      navRail,
      root,
      target,
    });
  }
  if (sidebar?.contains(target)) {
    return handlePinnedNavRailSidebarTab({
      content,
      event,
      navRail,
      root,
      sidebar,
      target,
    });
  }
  if (target.matches(`[${KEYBOARD_PANE_RESIZER_ATTR}="true"]`)) {
    return focusPaneOnEvent(
      event,
      event.shiftKey ? (sidebar ?? navRail) : content,
    );
  }
  if (target === root) {
    return focusPaneOnEvent(event, event.shiftKey ? content : navRail);
  }
  // Leave surrounding host chrome (rail collapse/move buttons, app bar,
  // taskbar) on native Tab so chrome remains reachable and never traps focus.
  return false;
}

export function handleTabPaneSwitch(
  event: ReactKeyboardEvent<HTMLElement>,
  root: HTMLElement,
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
    ? handlePaneFlowTab({
        backwardTarget: sidebar,
        event,
        forwardTarget: null,
        pane: content,
        root,
        target,
      })
    : false;
}
