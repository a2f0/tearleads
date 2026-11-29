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
  readonly previousFocus: HTMLElement | null;
}): void {
  const { body, button, close, closeButton, dialog, event, previousFocus } =
    params;
  if (event.key === "Tab") {
    const atCloseButton = event.target === closeButton;
    const atDialog = event.target === dialog;
    if (atCloseButton || (event.shiftKey && atDialog)) {
      if (!restoreElementFocus(previousFocus, button)) {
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

/**
 * Manages open/closed state, global `?` / `Escape` handling, scroll keys,
 * screensaver dismissal, and focus restoration for {@link KeyboardShortcutsButton}.
 */
export function useKeyboardShortcutsPopover(shortcutKey: string | null) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const screensaverActive = useOptionalScreensaver()?.isActive ?? false;

  const [state, dispatch] = useReducer(
    transitionKeyboardShortcutsPopover,
    INITIAL_KEYBOARD_SHORTCUTS_POPOVER_STATE,
  );
  const isOpen = state.status === "open";

  const closeWithoutFocusRestore = useCallback(() => {
    dispatch({ type: "close" });
  }, []);

  const closeWithRestore = useCallback(() => {
    dispatch({ type: "close" });
    restoreElementFocus(previousFocusRef.current, buttonRef.current);
  }, []);

  const openFromShortcut = useCallback((button: HTMLButtonElement) => {
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : button;
    dispatch({
      position: getButtonAnchorPosition(button),
      trigger: "shortcut",
      type: "open",
    });
  }, []);

  const handleToggleClick = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>) => {
      if (isOpen) {
        closeWithRestore();
        return;
      }
      previousFocusRef.current = event.currentTarget;
      dispatch({
        position: getButtonAnchorPosition(event.currentTarget),
        trigger: "button",
        type: "toggle",
      });
    },
    [closeWithRestore, isOpen],
  );

  useEffect(() => {
    if (screensaverActive && isOpen) {
      dispatch({ type: "close" });
    }
  }, [isOpen, screensaverActive]);

  useKeyboardShortcutsGlobalKeys({
    buttonRef,
    closeWithRestore,
    isOpen,
    openFromShortcut,
    popoverRef: dialogRef,
    screensaverActive,
    shortcutKey,
  });

  const handleDialogKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      handleDialogTabOrScrollKey({
        body: bodyRef.current,
        button: buttonRef.current,
        close: closeWithoutFocusRestore,
        closeButton: closeButtonRef.current,
        dialog: dialogRef.current,
        event,
        previousFocus: previousFocusRef.current,
      });
    },
    [closeWithoutFocusRestore],
  );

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
