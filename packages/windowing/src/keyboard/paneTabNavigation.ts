import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  findActiveRovingItem,
  findTabbableElements,
  findVisiblePane,
  focusPaneTarget,
  hasVisiblePrimaryComposite,
  isCompositeHeaderChrome,
  KEYBOARD_COMPOSITE_ATTR,
  KEYBOARD_ITEM_ATTR,
  KEYBOARD_PANE_PRIMARY_ATTR,
  KEYBOARD_PANE_RESIZER_ATTR,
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
  return composite && target !== composite && !target.closest("form")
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
  // Never wrap forward Tab from the end of non-primary content controls back
  // into sidebar: keep footers, taskbars, and sibling windows reachable.
  if (!event.shiftKey) {
    return false;
  }
  if (sidebar) {
    return focusSidebarFallback(event, sidebar);
  }
  return allIndex > 0 ? focusPrecedingHostChrome(event, root, content) : false;
}

function isPrimaryCompositeFocusTarget(
  pane: HTMLElement,
  target: HTMLElement,
): boolean {
  if (isCompositeHeaderChrome(target)) {
    return false;
  }
  const primary = target.closest<HTMLElement>(
    `[${KEYBOARD_PANE_PRIMARY_ATTR}="true"]`,
  );
  if (!primary || !pane.contains(primary)) {
    return false;
  }
  if (target === primary) {
    return true;
  }
  const item = target.closest<HTMLElement>(`[${KEYBOARD_ITEM_ATTR}]`);
  if (item && primary.contains(item)) {
    return true;
  }
  // A primary composite without roving item markers (for example an empty
  // container) toggles on its own contents, while a roving list/table keeps
  // non-item controls (such as a trailing "Show more" button) in normal flow.
  return primary.querySelector(`[${KEYBOARD_ITEM_ATTR}]`) === null;
}

function handleDualPrimarySidebarTab(
  event: ReactKeyboardEvent<HTMLElement>,
  sidebar: HTMLElement,
  content: HTMLElement,
  target: HTMLElement,
): boolean {
  if (target === sidebar || isPrimaryCompositeFocusTarget(sidebar, target)) {
    return focusPaneOnEvent(event, content);
  }
  return !event.shiftKey
    ? handleSidebarForwardTab(event, sidebar, content, target)
    : false;
}

function handleDualPrimaryContentTab(
  event: ReactKeyboardEvent<HTMLElement>,
  root: HTMLElement,
  content: HTMLElement,
  sidebar: HTMLElement,
  target: HTMLElement,
): boolean {
  if (
    isPrimaryCompositeFocusTarget(content, target) &&
    !target.closest("form")
  ) {
    return focusPaneOnEvent(event, sidebar);
  }
  return handleContentTab(event, root, content, sidebar, target);
}

function handleDualPrimaryPaneTab(
  event: ReactKeyboardEvent<HTMLElement>,
  root: HTMLElement,
  sidebar: HTMLElement,
  content: HTMLElement,
  target: HTMLElement,
): boolean {
  if (target.matches(`[${KEYBOARD_PANE_RESIZER_ATTR}="true"]`)) {
    return focusPaneOnEvent(event, event.shiftKey ? sidebar : content);
  }
  if (target === root) {
    return focusPaneOnEvent(event, event.shiftKey ? content : sidebar);
  }
  if (sidebar.contains(target)) {
    return handleDualPrimarySidebarTab(event, sidebar, content, target);
  }
  if (content.contains(target)) {
    return handleDualPrimaryContentTab(event, root, content, sidebar, target);
  }
  // Leave surrounding host chrome (title bar, menu bar, toolbar, rail, taskbar)
  // on native Tab so chrome remains reachable and never traps focus.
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
  const sidebar = findVisiblePane(root, "sidebar");
  const content = findVisiblePane(root, "content");

  if (
    sidebar &&
    content &&
    hasVisiblePrimaryComposite(sidebar) &&
    hasVisiblePrimaryComposite(content)
  ) {
    return handleDualPrimaryPaneTab(event, root, sidebar, content, target);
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
