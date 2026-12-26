import {
  getTabbableElements,
  hasOverflowingScrollerInDirection,
} from "./tabbableElements";

let cancelPendingRecovery: (() => void) | null = null;

export function isDocumentFallbackFocus(active: Element | null): boolean {
  return (
    active === null ||
    active === document.body ||
    active === document.documentElement
  );
}

export function isPlainTabKey(event: KeyboardEvent): boolean {
  return (
    event.key === "Tab" &&
    !event.defaultPrevented &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey
  );
}

function focusDialogContainer(dialog: HTMLElement): void {
  if (!dialog.hasAttribute("tabindex")) {
    dialog.tabIndex = -1;
  }
  dialog.focus();
}

function isNativeMediaWithControls(element: HTMLElement): boolean {
  return (
    (element.tagName === "AUDIO" || element.tagName === "VIDEO") &&
    element.hasAttribute("controls")
  );
}

/**
 * Watches one unprevented Tab transition and pulls focus to `target` if the
 * browser leaves `dialog` (for example after exiting built-in `<audio>`/`<video>`
 * controls, skipping a plain overflowing scroller on Safari, or skipping
 * buttons/links on WKWebView without Full Keyboard Access).
 */
function recoverFocusAfterNativeTab(
  dialog: HTMLElement,
  target: HTMLElement,
): void {
  cancelPendingRecovery?.();
  const doc = dialog.ownerDocument;
  const view = doc.defaultView;
  let settled = false;
  let timerId: number | undefined;

  const cleanup = () => {
    if (settled) {
      return;
    }
    settled = true;
    if (cancelPendingRecovery === cleanup) {
      cancelPendingRecovery = null;
    }
    doc.removeEventListener("focusin", handleFocusIn, true);
    doc.removeEventListener("pointerdown", cleanup, true);
    if (timerId !== undefined && view) {
      view.clearTimeout(timerId);
    }
  };

  const recoverIfEscaped = () => {
    cleanup();
    if (!dialog.isConnected || !target.isConnected) {
      return;
    }
    const current = doc.activeElement;
    if (!(current instanceof Element) || !dialog.contains(current)) {
      target.focus();
    }
  };

  const handleFocusIn = (focusEvent: FocusEvent) => {
    const next = focusEvent.target;
    if (next instanceof Node && dialog.contains(next)) {
      cleanup();
      return;
    }
    recoverIfEscaped();
  };

  cancelPendingRecovery = cleanup;
  doc.addEventListener("focusin", handleFocusIn, true);
  doc.addEventListener("pointerdown", cleanup, true);
  timerId = view?.setTimeout(recoverIfEscaped, 0);
}

function handleBoundaryWrap(
  dialog: HTMLElement,
  active: HTMLElement,
  tabbables: readonly HTMLElement[],
  target: HTMLElement,
  event: KeyboardEvent,
): void {
  // Browsers keep `document.activeElement` on `<audio>`/`<video>` while tabbing
  // through built-in media controls, and Chromium/Firefox tab into overflowing
  // scroll containers. Leave Tab native in those cases and recover if focus
  // exits `dialog`.
  if (
    isNativeMediaWithControls(active) ||
    hasOverflowingScrollerInDirection(dialog, active, tabbables, event.shiftKey)
  ) {
    recoverFocusAfterNativeTab(dialog, target);
    return;
  }
  event.preventDefault();
  target.focus();
}

function trapFromNonTabbableFocus(
  dialog: HTMLElement,
  active: Element,
  tabbables: readonly HTMLElement[],
  first: HTMLElement,
  last: HTMLElement,
  event: KeyboardEvent,
): void {
  // `active` sits inside `dialog` on a non-tabbable element (such as `dialog`
  // itself, an internal `tabIndex={-1}` body container, or a focused scroller).
  // Wrap only when no tabbable descendant or overflowing scroller lies in the
  // requested direction inside `dialog`.
  const hasTabbableInDirection = event.shiftKey
    ? tabbables.some((element) =>
        Boolean(
          element.compareDocumentPosition(active) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      )
    : tabbables.some((element) =>
        Boolean(
          active.compareDocumentPosition(element) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      );
  const target = event.shiftKey ? last : first;
  if (
    hasTabbableInDirection ||
    hasOverflowingScrollerInDirection(dialog, active, tabbables, event.shiftKey)
  ) {
    recoverFocusAfterNativeTab(dialog, target);
    return;
  }
  event.preventDefault();
  target.focus();
}

/**
 * Keeps sequential `Tab` and `Shift+Tab` navigation strictly inside `dialog`.
 * Middle transitions are left unprevented so the browser advances naturally
 * (with post-Tab escape recovery for browsers that skip buttons/links), while
 * boundary, outside-dialog, and zero-tabbable transitions are intercepted so
 * focus never escapes behind the modal.
 */
export function trapTabInDialog(
  dialog: HTMLElement,
  event: KeyboardEvent,
): void {
  cancelPendingRecovery?.();
  const tabbables = getTabbableElements(dialog);
  const active = dialog.ownerDocument.activeElement;

  const first = tabbables[0];
  const last = tabbables[tabbables.length - 1];
  if (!first || !last) {
    event.preventDefault();
    if (active !== dialog) {
      focusDialogContainer(dialog);
    }
    return;
  }

  const wrapTarget = event.shiftKey ? last : first;
  if (!(active instanceof Element) || !dialog.contains(active)) {
    event.preventDefault();
    wrapTarget.focus();
    return;
  }

  const activeIndex =
    active instanceof HTMLElement ? tabbables.indexOf(active) : -1;
  if (!(active instanceof HTMLElement) || activeIndex === -1) {
    trapFromNonTabbableFocus(dialog, active, tabbables, first, last, event);
    return;
  }

  const atBoundary = event.shiftKey
    ? activeIndex === 0
    : activeIndex === tabbables.length - 1;
  if (atBoundary) {
    handleBoundaryWrap(dialog, active, tabbables, wrapTarget, event);
    return;
  }

  recoverFocusAfterNativeTab(dialog, wrapTarget);
}
