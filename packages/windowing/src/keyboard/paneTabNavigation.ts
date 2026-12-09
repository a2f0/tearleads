import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  findActiveRovingItem,
  findTabbableElements,
  findVisiblePane,
  focusPaneTarget,
  hasVisiblePrimaryComposite,
  isCompositeHeaderChrome,
  KEYBOARD_COMPOSITE_ATTR,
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

type ScopedTabOutcome = "boundary" | "handled" | "native";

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

function advanceWithinFormTabOrder(
  event: ReactKeyboardEvent<HTMLElement>,
  form: HTMLFormElement,
  target: HTMLElement,
): ScopedTabOutcome {
  const formTabbables = findTabbableElements(form);
  const currentIndex = formTabbables.indexOf(target);
  if (currentIndex < 0) {
    const neighbor = findProgrammaticNeighbor(
      formTabbables,
      form,
      target,
      event.shiftKey,
    );
    if (!neighbor) {
      return "boundary";
    }
    neighbor.focus();
    return consumeKeyEvent(event) ? "handled" : "boundary";
  }
  const direction: -1 | 1 = event.shiftKey ? -1 : 1;
  return formTabbables[currentIndex + direction] ? "native" : "boundary";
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
  // Never wrap forward Tab from the end of non-dual-composite content back
  // into sidebar: keep footers, taskbars, and sibling windows reachable.
  if (!event.shiftKey) {
    return false;
  }
  if (sidebar) {
    return focusSidebarFallback(event, sidebar);
  }
  return allIndex > 0 ? focusPrecedingHostChrome(event, root, content) : false;
}

function handleDualPrimaryContentTab(
  event: ReactKeyboardEvent<HTMLElement>,
  content: HTMLElement,
  sidebar: HTMLElement,
  target: HTMLElement,
): boolean {
  const form = target.closest<HTMLFormElement>("form");
  if (form && content.contains(form)) {
    const outcome = advanceWithinFormTabOrder(event, form, target);
    if (outcome !== "boundary") {
      return outcome === "handled";
    }
  }
  return focusPaneOnEvent(event, sidebar);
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
    return focusPaneOnEvent(event, content);
  }
  if (content.contains(target)) {
    return handleDualPrimaryContentTab(event, content, sidebar, target);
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
