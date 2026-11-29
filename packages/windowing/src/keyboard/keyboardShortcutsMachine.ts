import type { MenuPosition } from "../menu/Menu";
import { isEditableKeyboardTarget, isModalOrMenuTarget } from "./paneTargets";

export type KeyboardShortcutsPopoverState =
  | { readonly status: "closed" }
  | {
      readonly position: MenuPosition;
      readonly restoreFocusTo: HTMLElement | null;
      readonly status: "open";
    };

export type KeyboardShortcutsPopoverEvent =
  | { readonly type: "close" }
  | {
      readonly position: MenuPosition;
      readonly restoreFocusTo: HTMLElement | null;
      readonly type: "open";
    };

export const INITIAL_KEYBOARD_SHORTCUTS_POPOVER_STATE: KeyboardShortcutsPopoverState =
  { status: "closed" };

/** Pure state transition for the keyboard shortcuts popover. */
export function transitionKeyboardShortcutsPopover(
  state: KeyboardShortcutsPopoverState,
  event: KeyboardShortcutsPopoverEvent,
): KeyboardShortcutsPopoverState {
  switch (event.type) {
    case "close":
      return state.status === "closed"
        ? state
        : INITIAL_KEYBOARD_SHORTCUTS_POPOVER_STATE;
    case "open":
      return {
        position: event.position,
        restoreFocusTo: event.restoreFocusTo,
        status: "open",
      };
  }
}

/**
 * True when `element` or any ancestor hides it from layout or interaction
 * (for example an inactive workspace pane with `display: none`).
 */
export function isShortcutsTriggerHidden(element: HTMLElement): boolean {
  let current: HTMLElement | null = element;
  while (current) {
    if (
      current.hidden ||
      current.hasAttribute("inert") ||
      current.getAttribute("aria-hidden") === "true"
    ) {
      return true;
    }
    const style = getComputedStyle(current);
    if (style.display === "none" || style.visibility === "hidden") {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

function isOpenToggleTarget(
  target: EventTarget | null,
  popover: HTMLElement | null,
  buttonScope: Element | null,
): boolean {
  if (popover && target instanceof Node && popover.contains(target)) {
    return true;
  }
  if (!buttonScope || !(target instanceof Node)) {
    return true;
  }
  return (
    buttonScope.contains(target) ||
    target === document.body ||
    target === document.documentElement
  );
}

function matchesClosedToggleScope(
  target: EventTarget | null,
  buttonScope: Element | null,
  lastFocusedScope: Element | null,
): boolean {
  if (isModalOrMenuTarget(target)) {
    return false;
  }
  const targetApp =
    target instanceof Element ? target.closest('[role="application"]') : null;
  if (targetApp !== null) {
    return buttonScope === targetApp;
  }
  if (
    buttonScope &&
    lastFocusedScope instanceof HTMLElement &&
    lastFocusedScope.isConnected &&
    !isShortcutsTriggerHidden(lastFocusedScope)
  ) {
    return buttonScope === lastFocusedScope;
  }
  return true;
}

/**
 * Decides whether a document-level `keydown` event should toggle this
 * keyboard-shortcuts button's popover. Scopes presses inside an application
 * pane (`[role="application"]`) to that pane's own tray button, and when focus
 * sits outside any pane (such as `document.body`), defers to the pane that
 * last held focus when known and visible.
 */
export function shouldHandleShortcutToggleKeyDown(params: {
  readonly button: HTMLElement | null;
  readonly event: Pick<
    KeyboardEvent,
    "altKey" | "ctrlKey" | "defaultPrevented" | "key" | "metaKey" | "repeat"
  > & { readonly target: EventTarget | null };
  readonly isOpen: boolean;
  readonly lastFocusedScope?: Element | null | undefined;
  readonly popover: HTMLElement | null;
  readonly screensaverActive: boolean;
  readonly shortcutKey: string | null;
}): boolean {
  const {
    button,
    event,
    isOpen,
    lastFocusedScope = null,
    popover,
    screensaverActive,
    shortcutKey,
  } = params;
  if (
    !button ||
    !shortcutKey ||
    screensaverActive ||
    event.defaultPrevented ||
    event.repeat ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.key !== shortcutKey ||
    isShortcutsTriggerHidden(button) ||
    isEditableKeyboardTarget(event.target)
  ) {
    return false;
  }

  const buttonScope = button.closest('[role="application"]');
  return isOpen
    ? isOpenToggleTarget(event.target, popover, buttonScope)
    : matchesClosedToggleScope(event.target, buttonScope, lastFocusedScope);
}
