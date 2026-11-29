import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  useCallback,
  useEffect,
  useReducer,
  useRef,
} from "react";
import type { MenuPosition } from "../menu/Menu";
import { useOptionalScreensaver } from "../screensaver/ScreensaverProvider";
import {
  INITIAL_KEYBOARD_SHORTCUTS_POPOVER_STATE,
  shouldHandleShortcutToggleKeyDown,
  transitionKeyboardShortcutsPopover,
} from "./keyboardShortcutsMachine";

const SCROLL_STEP_PX = 48;

// Coordinates multiple mounted KeyboardShortcutsButtons (for example in
// split-pane or multi-workspace layouts): only one popover may be open at a
// time, and `?` pressed on `document.body` targets the pane that last held
// focus.
let activeCloser: (() => void) | null = null;
let lastFocusedApplicationScope: HTMLElement | null = null;
let mountedButtonCount = 0;

function handleTrackedFocusIn(event: FocusEvent): void {
  // Visibility is checked lazily when `?` is pressed, avoiding style
  // recalculation on every focus change across the document.
  const scope =
    event.target instanceof Element
      ? event.target.closest<HTMLElement>('[role="application"]')
      : null;
  if (scope) {
    lastFocusedApplicationScope = scope;
  }
}

function subscribeApplicationFocusTracker(): () => void {
  if (mountedButtonCount === 0) {
    document.addEventListener("focusin", handleTrackedFocusIn, true);
  }
  mountedButtonCount += 1;
  return () => {
    mountedButtonCount = Math.max(0, mountedButtonCount - 1);
    if (mountedButtonCount === 0) {
      document.removeEventListener("focusin", handleTrackedFocusIn, true);
      lastFocusedApplicationScope = null;
    }
  };
}

function claimActivePopover(closeSelf: () => void): void {
  if (activeCloser && activeCloser !== closeSelf) {
    activeCloser();
  }
  activeCloser = closeSelf;
}

function releaseActivePopover(closeSelf: () => void): void {
  if (activeCloser === closeSelf) {
    activeCloser = null;
  }
}

function getButtonAnchorPosition(button: HTMLElement): MenuPosition {
  const rect = button.getBoundingClientRect();
  return { x: rect.left, y: rect.top };
}

function restoreElementFocus(
  preferred: HTMLElement | null,
  fallback: HTMLElement | null,
): boolean {
  const target = preferred?.isConnected
    ? preferred
    : fallback?.isConnected
      ? fallback
      : null;
  if (!target) {
    return false;
  }
  target.focus({ preventScroll: true });
  return document.activeElement === target && target !== document.body;
}

function handleBodyScrollKey(
  event: ReactKeyboardEvent<HTMLElement>,
  body: HTMLElement | null,
): boolean {
  if (!body || event.altKey || event.ctrlKey || event.metaKey) {
    return false;
  }
  const maxScroll = body.scrollHeight - body.clientHeight;
  if (maxScroll <= 0) {
    return false;
  }
  switch (event.key) {
    case "ArrowDown":
      body.scrollTop = Math.min(maxScroll, body.scrollTop + SCROLL_STEP_PX);
      return true;
    case "ArrowUp":
      body.scrollTop = Math.max(0, body.scrollTop - SCROLL_STEP_PX);
      return true;
    case "PageDown":
      body.scrollTop = Math.min(
        maxScroll,
        body.scrollTop + Math.max(SCROLL_STEP_PX, body.clientHeight - 32),
      );
      return true;
    case "PageUp":
      body.scrollTop = Math.max(
        0,
        body.scrollTop - Math.max(SCROLL_STEP_PX, body.clientHeight - 32),
      );
      return true;
    case "Home":
      body.scrollTop = 0;
      return true;
    case "End":
      body.scrollTop = maxScroll;
      return true;
    default:
      return false;
  }
}

function handleDialogTabOrScrollKey(params: {
  readonly body: HTMLElement | null;
  readonly button: HTMLElement | null;
  readonly close: () => void;
  readonly closeButton: HTMLElement | null;
  readonly dialog: HTMLElement | null;
  readonly event: ReactKeyboardEvent<HTMLElement>;
  readonly restoreFocusTo: HTMLElement | null;
}): void {
  const { body, button, close, closeButton, dialog, event, restoreFocusTo } =
    params;
  if (event.key === "Tab") {
    const atCloseButton = event.target === closeButton;
    const atDialog = event.target === dialog;
    if (atCloseButton || (event.shiftKey && atDialog)) {
      const restored = restoreElementFocus(restoreFocusTo, button);
      // When opened via `?` from elsewhere in the app, return directly to that
      // prior element without advancing past it; when opened from the tray
      // button, let native Tab continue from the button to adjacent controls.
      if (!restored || (restoreFocusTo !== null && restoreFocusTo !== button)) {
        event.preventDefault();
      }
      close();
    }
    return;
  }
  if (handleBodyScrollKey(event, body)) {
    event.preventDefault();
    event.stopPropagation();
  }
}

function useKeyboardShortcutsGlobalKeys(params: {
  readonly buttonRef: RefObject<HTMLButtonElement | null>;
  readonly closeWithRestore: () => void;
  readonly isOpen: boolean;
  readonly openFromShortcut: (button: HTMLButtonElement) => void;
  readonly popoverRef: RefObject<HTMLElement | null>;
  readonly screensaverActive: boolean;
  readonly shortcutKey: string | null;
}) {
  const {
    buttonRef,
    closeWithRestore,
    isOpen,
    openFromShortcut,
    popoverRef,
    screensaverActive,
    shortcutKey,
  } = params;

  useEffect(() => {
    function handleDocumentKeyDown(event: KeyboardEvent) {
      if (
        isOpen &&
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey
      ) {
        event.preventDefault();
        event.stopPropagation();
        closeWithRestore();
        return;
      }

      if (
        !shouldHandleShortcutToggleKeyDown({
          button: buttonRef.current,
          event,
          isOpen,
          lastFocusedScope: lastFocusedApplicationScope,
          popover: popoverRef.current,
          screensaverActive,
          shortcutKey,
        })
      ) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      if (isOpen) {
        closeWithRestore();
      } else if (buttonRef.current) {
        openFromShortcut(buttonRef.current);
      }
    }

    document.addEventListener("keydown", handleDocumentKeyDown, true);
    return () => {
      document.removeEventListener("keydown", handleDocumentKeyDown, true);
    };
  }, [
    buttonRef,
    closeWithRestore,
    isOpen,
    openFromShortcut,
    popoverRef,
    screensaverActive,
    shortcutKey,
  ]);
}

function usePopoverCoordinationEffects(params: {
  readonly buttonRef: RefObject<HTMLButtonElement | null>;
  readonly closeWithoutFocusRestore: () => void;
  readonly closeWithRestore: () => void;
  readonly dialogRef: RefObject<HTMLElement | null>;
  readonly isOpen: boolean;
  readonly openFromShortcut: (button: HTMLButtonElement) => void;
  readonly screensaverActive: boolean;
  readonly shortcutKey: string | null;
}) {
  const { closeWithoutFocusRestore, isOpen, screensaverActive } = params;
  useEffect(() => subscribeApplicationFocusTracker(), []);
  useEffect(
    () => () => releaseActivePopover(closeWithoutFocusRestore),
    [closeWithoutFocusRestore],
  );
  useEffect(() => {
    if (screensaverActive && isOpen) {
      closeWithoutFocusRestore();
    }
  }, [closeWithoutFocusRestore, isOpen, screensaverActive]);

  useKeyboardShortcutsGlobalKeys({
    buttonRef: params.buttonRef,
    closeWithRestore: params.closeWithRestore,
    isOpen,
    openFromShortcut: params.openFromShortcut,
    popoverRef: params.dialogRef,
    screensaverActive,
    shortcutKey: params.shortcutKey,
  });
}

function usePopoverDialogKeyDown(params: {
  readonly bodyRef: RefObject<HTMLDivElement | null>;
  readonly buttonRef: RefObject<HTMLButtonElement | null>;
  readonly closeButtonRef: RefObject<HTMLButtonElement | null>;
  readonly closeWithoutFocusRestore: () => void;
  readonly dialogRef: RefObject<HTMLElement | null>;
  readonly restoreFocusTo: HTMLElement | null;
}) {
  const {
    bodyRef,
    buttonRef,
    closeButtonRef,
    closeWithoutFocusRestore,
    dialogRef,
    restoreFocusTo,
  } = params;
  return useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      handleDialogTabOrScrollKey({
        body: bodyRef.current,
        button: buttonRef.current,
        close: closeWithoutFocusRestore,
        closeButton: closeButtonRef.current,
        dialog: dialogRef.current,
        event,
        restoreFocusTo,
      });
    },
    [
      bodyRef,
      buttonRef,
      closeButtonRef,
      closeWithoutFocusRestore,
      dialogRef,
      restoreFocusTo,
    ],
  );
}

/**
 * Manages open/closed state, single-open cross-pane coordination, global `?` /
 * `Escape` handling, scroll keys, screensaver dismissal, and focus restoration
 * for {@link KeyboardShortcutsButton}.
 */
export function useKeyboardShortcutsPopover(shortcutKey: string | null) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const screensaverActive = useOptionalScreensaver()?.isActive ?? false;

  const [state, dispatch] = useReducer(
    transitionKeyboardShortcutsPopover,
    INITIAL_KEYBOARD_SHORTCUTS_POPOVER_STATE,
  );
  const isOpen = state.status === "open";
  const restoreFocusTo = isOpen ? state.restoreFocusTo : null;

  const closeWithoutFocusRestore = useCallback(() => {
    releaseActivePopover(closeWithoutFocusRestore);
    dispatch({ type: "close" });
  }, []);

  const openPopover = useCallback(
    (button: HTMLButtonElement, targetToRestore: HTMLElement | null) => {
      claimActivePopover(closeWithoutFocusRestore);
      dispatch({
        position: getButtonAnchorPosition(button),
        restoreFocusTo: targetToRestore,
        type: "open",
      });
    },
    [closeWithoutFocusRestore],
  );

  const closeWithRestore = useCallback(() => {
    releaseActivePopover(closeWithoutFocusRestore);
    dispatch({ type: "close" });
    restoreElementFocus(restoreFocusTo, buttonRef.current);
  }, [closeWithoutFocusRestore, restoreFocusTo]);

  const openFromShortcut = useCallback(
    (button: HTMLButtonElement) => {
      const active = document.activeElement;
      openPopover(button, active instanceof HTMLElement ? active : button);
    },
    [openPopover],
  );

  const handleToggleClick = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>) => {
      if (isOpen) {
        closeWithRestore();
      } else {
        openPopover(event.currentTarget, event.currentTarget);
      }
    },
    [closeWithRestore, isOpen, openPopover],
  );

  usePopoverCoordinationEffects({
    buttonRef,
    closeWithoutFocusRestore,
    closeWithRestore,
    dialogRef,
    isOpen,
    openFromShortcut,
    screensaverActive,
    shortcutKey,
  });

  const handleDialogKeyDown = usePopoverDialogKeyDown({
    bodyRef,
    buttonRef,
    closeButtonRef,
    closeWithoutFocusRestore,
    dialogRef,
    restoreFocusTo,
  });

  return {
    bodyRef,
    buttonRef,
    closeButtonRef,
    closeWithoutFocusRestore,
    closeWithRestore,
    dialogRef,
    handleDialogKeyDown,
    handleToggleClick,
    isOpen,
    state,
  };
}
