import { type RefObject, useEffect, useEffectEvent } from "react";
import {
  isDocumentFallbackFocus,
  isPlainTabKey,
  trapTabInDialog,
} from "./modalFocusTrap";
import {
  isDisabledControl,
  isElementHiddenOrInert,
  MODAL_DIALOG_SELECTOR,
  OVERLAY_POPUP_SELECTOR,
} from "./tabbableElements";

interface ModalEscapeEntry {
  readonly getDialog: () => HTMLElement | null;
  readonly onClose: () => void;
}

const modalEscapeStack: ModalEscapeEntry[] = [];

function findFocusedModalEntry(): ModalEscapeEntry | undefined {
  const active = document.activeElement;
  if (active instanceof Node) {
    for (let index = modalEscapeStack.length - 1; index >= 0; index -= 1) {
      const entry = modalEscapeStack[index];
      const dialog = entry?.getDialog();
      if (dialog?.contains(active)) {
        return entry;
      }
    }
  }
  return undefined;
}

function findActiveModalTarget(): ModalEscapeEntry | undefined {
  const focused = findFocusedModalEntry();
  if (focused) {
    return focused;
  }
  const active = document.activeElement;
  if (active instanceof Element && active.closest(OVERLAY_POPUP_SELECTOR)) {
    return undefined;
  }
  for (let index = modalEscapeStack.length - 1; index >= 0; index -= 1) {
    const entry = modalEscapeStack[index];
    const dialog = entry?.getDialog() ?? null;
    if (!dialog || doesModalCoverActiveElement(dialog, active)) {
      return entry;
    }
  }
  return undefined;
}

const KEYBOARD_PANE_HOST_SELECTOR = '[data-keyboard-pane-host="true"]';
const WINDOW_CONTENT_PANE_SELECTOR =
  ".window-body-content, .window-sidebar-content";
const ROUTED_PANE_MAIN_SELECTOR = ".routed-pane-main";
const VIEWPORT_BACKDROP_SELECTOR = ".mini-app-modal-backdrop--viewport";

function isUsableModalDialog(
  dialog: HTMLElement | null,
): dialog is HTMLElement {
  if (!dialog?.isConnected) {
    return false;
  }
  return !isElementHiddenOrInert(dialog, dialog.ownerDocument.documentElement);
}

function isPanePinnedBackdrop(
  dialog: HTMLElement,
  routedMain: HTMLElement,
): boolean {
  const backdrop = dialog.closest<HTMLElement>(".mini-app-modal-backdrop");
  if (!backdrop) {
    return false;
  }
  if (backdrop.classList.contains("mini-app-modal-backdrop--floating")) {
    return true;
  }
  const position =
    backdrop.ownerDocument.defaultView?.getComputedStyle(backdrop).position;
  if (position === "sticky") {
    return true;
  }
  const offsetParent = backdrop.offsetParent;
  return offsetParent instanceof Element && routedMain.contains(offsetParent);
}

function resolveModalCoveredRegion(dialog: HTMLElement): HTMLElement | null {
  if (dialog.closest(VIEWPORT_BACKDROP_SELECTOR) !== null) {
    return null;
  }
  const windowContentPane = dialog.closest<HTMLElement>(
    WINDOW_CONTENT_PANE_SELECTOR,
  );
  if (windowContentPane) {
    return windowContentPane;
  }
  const routedMain = dialog.closest<HTMLElement>(ROUTED_PANE_MAIN_SELECTOR);
  if (routedMain && isPanePinnedBackdrop(dialog, routedMain)) {
    return routedMain;
  }
  return dialog.closest<HTMLElement>(KEYBOARD_PANE_HOST_SELECTOR);
}

function doesModalCoverActiveElement(
  dialog: HTMLElement,
  active: Element | null,
): boolean {
  if (isDocumentFallbackFocus(active)) {
    return true;
  }
  if (active instanceof Node && active.contains(dialog)) {
    return true;
  }
  const coveredRegion = resolveModalCoveredRegion(dialog);
  return coveredRegion === null || coveredRegion.contains(active);
}

function findCoveredModalDialog(active: Element | null): HTMLElement | null {
  if (active instanceof Element && active.closest(OVERLAY_POPUP_SELECTOR)) {
    return null;
  }
  for (let index = modalEscapeStack.length - 1; index >= 0; index -= 1) {
    const dialog = modalEscapeStack[index]?.getDialog() ?? null;
    if (
      isUsableModalDialog(dialog) &&
      doesModalCoverActiveElement(dialog, active)
    ) {
      return dialog;
    }
  }
  return null;
}

function findActiveModalDialog(): HTMLElement | null {
  const focusedDialog = findFocusedModalEntry()?.getDialog() ?? null;
  if (isUsableModalDialog(focusedDialog)) {
    return focusedDialog;
  }
  return findCoveredModalDialog(document.activeElement);
}

export function hasRegisteredModalDialog(): boolean {
  return findActiveModalDialog() !== null;
}

function handleDocumentTabCapture(event: KeyboardEvent): void {
  if (!isPlainTabKey(event)) {
    return;
  }
  // Intercept out-of-dialog Tab in capture phase so ancestor window/pane
  // key handlers cannot move focus onto covered background controls before the
  // bubble listener runs. In-dialog Tab stays in bubble phase so modal-local
  // controls keep first refusal.
  const focusedDialog = findFocusedModalEntry()?.getDialog() ?? null;
  if (isUsableModalDialog(focusedDialog)) {
    return;
  }
  const dialog = findCoveredModalDialog(document.activeElement);
  if (!dialog) {
    return;
  }
  trapTabInDialog(dialog, event);
  if (event.defaultPrevented) {
    event.stopPropagation();
  }
}

function handleDocumentKeyDown(event: KeyboardEvent): void {
  if (event.defaultPrevented) {
    return;
  }
  if (event.key === "Escape") {
    const target = findActiveModalTarget();
    if (!target) {
      return;
    }
    event.preventDefault();
    target.onClose();
    return;
  }
  if (isPlainTabKey(event)) {
    const dialog = findActiveModalDialog();
    if (!dialog) {
      return;
    }
    trapTabInDialog(dialog, event);
  }
}

interface ModalEscapeOptions {
  /** Keep Escape intercepted by this modal without invoking `onClose` (e.g. while an in-flight mutation runs). */
  readonly escapeDisabled?: boolean | undefined;
}

const DEFERRED_FOCUS_RESTORE_TIMEOUT_MS = 250;
let cancelPendingFocusRestore: (() => void) | null = null;

function cancelDeferredFocusRestore(): void {
  cancelPendingFocusRestore?.();
}

function restoreOpenerFocus(previouslyFocused: HTMLElement): void {
  cancelDeferredFocusRestore();
  if (!previouslyFocused.isConnected) {
    return;
  }
  previouslyFocused.focus();
  if (
    previouslyFocused.ownerDocument.activeElement === previouslyFocused ||
    !isDisabledControl(previouslyFocused)
  ) {
    return;
  }

  // A triggering toolbar action may re-enable in a sibling passive effect
  // (e.g. `useWindowTitleBarAction`), which React schedules in a later task
  // after this unmount cleanup runs. Watch for `disabled` to clear within a
  // bounded window and cancel immediately if focus moves, the user interacts,
  // or another modal opens.
  const doc = previouslyFocused.ownerDocument;
  const view = doc.defaultView;
  let settled = false;
  let observer: MutationObserver | null = null;
  let timerId: number | undefined;

  const cleanup = () => {
    if (settled) {
      return;
    }
    settled = true;
    if (cancelPendingFocusRestore === cleanup) {
      cancelPendingFocusRestore = null;
    }
    observer?.disconnect();
    observer = null;
    doc.removeEventListener("focusin", cleanup, true);
    doc.removeEventListener("pointerdown", cleanup, true);
    if (timerId !== undefined && view) {
      view.clearTimeout(timerId);
    }
  };

  const tryRestore = () => {
    if (settled) {
      return;
    }
    if (
      !previouslyFocused.isConnected ||
      hasRegisteredModalDialog() ||
      !isDocumentFallbackFocus(doc.activeElement)
    ) {
      cleanup();
      return;
    }
    if (!isDisabledControl(previouslyFocused)) {
      cleanup();
      previouslyFocused.focus();
    }
  };

  cancelPendingFocusRestore = cleanup;
  doc.addEventListener("focusin", cleanup, true);
  doc.addEventListener("pointerdown", cleanup, true);

  if (typeof MutationObserver === "function") {
    observer = new MutationObserver(tryRestore);
    observer.observe(previouslyFocused, {
      attributeFilter: ["disabled"],
      attributes: true,
    });
    let ancestor = previouslyFocused.parentElement;
    while (ancestor) {
      if (ancestor.tagName === "FIELDSET") {
        observer.observe(ancestor, {
          attributeFilter: ["disabled"],
          attributes: true,
        });
      }
      ancestor = ancestor.parentElement;
    }
  }

  if (view) {
    timerId = view.setTimeout(() => {
      tryRestore();
      cleanup();
    }, DEFERRED_FOCUS_RESTORE_TIMEOUT_MS);
  }
}

/**
 * The app's modal dismiss-and-focus contract: close on Escape, trap Tab and
 * Shift+Tab inside the active dialog, move focus to `initialFocusRef` on open,
 * and restore it to the triggering element on close, so keyboard focus is
 * never dropped to the document body or allowed to escape behind the modal.
 *
 * Initial focus is moved imperatively inside `useEffect` (never via `autoFocus`)
 * so `document.activeElement` still points to the triggering control outside
 * the dialog before focus moves, and React `<StrictMode>` mount-cleanup-remount
 * restores and re-applies dialog focus cleanly. Escape and Tab route through a
 * LIFO, focus-aware stack so a background or busy modal never steals keyboard
 * navigation from a newer or focused dialog.
 */
export function useModalEscapeAndFocusRestore(
  onClose: () => void,
  initialFocusRef: RefObject<HTMLElement | null>,
  options?: ModalEscapeOptions,
): void {
  const escapeDisabled = options?.escapeDisabled ?? false;
  const close = useEffectEvent(() => {
    if (!escapeDisabled) {
      onClose();
    }
  });

  useEffect(() => {
    let cachedDialog: HTMLElement | null = null;
    const resolveDialog = (): HTMLElement | null => {
      const fromRef =
        initialFocusRef.current?.closest<HTMLElement>(MODAL_DIALOG_SELECTOR) ??
        null;
      if (fromRef) {
        cachedDialog = fromRef;
        return fromRef;
      }
      if (cachedDialog?.isConnected) {
        return cachedDialog;
      }
      cachedDialog = null;
      return null;
    };

    resolveDialog();

    const entry: ModalEscapeEntry = {
      getDialog: resolveDialog,
      onClose: close,
    };
    if (modalEscapeStack.length === 0) {
      document.addEventListener("keydown", handleDocumentTabCapture, true);
      document.addEventListener("keydown", handleDocumentKeyDown);
    }
    modalEscapeStack.push(entry);
    return () => {
      const index = modalEscapeStack.indexOf(entry);
      if (index !== -1) {
        modalEscapeStack.splice(index, 1);
      }
      if (modalEscapeStack.length === 0) {
        document.removeEventListener("keydown", handleDocumentTabCapture, true);
        document.removeEventListener("keydown", handleDocumentKeyDown);
      }
    };
  }, [initialFocusRef]);

  useEffect(() => {
    cancelDeferredFocusRestore();
    const previouslyFocused = document.activeElement;
    initialFocusRef.current?.focus();
    return () => {
      if (previouslyFocused instanceof HTMLElement) {
        restoreOpenerFocus(previouslyFocused);
      }
    };
  }, [initialFocusRef]);
}
