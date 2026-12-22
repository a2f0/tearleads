import { type RefObject, type TouchEvent, useCallback, useRef } from "react";

// The phone shell's mark while a software keyboard covers part of it. It stays
// closed for a hardware keyboard, whose user keeps the focused box and its
// ArrowDown into the results.
const SOFTWARE_KEYBOARD_OPEN_SELECTOR = '[data-keyboard="open"]';
const SEARCH_TOOLBAR_SELECTOR = ".search-toolbar";
// A finger wobbles during a tap. Putting the keyboard away for that would move
// the results before the finger lifts, and the tap would miss its row.
const DRAG_TOLERANCE_PX = 10;

/**
 * Let go of a phone's software keyboard once the reader turns from typing to
 * the results, which it covers half of: on the keyboard's Search key, and on a
 * drag anywhere below the toolbar.
 */
export function useSearchKeyboardDismiss(params: {
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly submitQuery: () => void;
}): {
  readonly onSubmitQuery: () => void;
  readonly touchHandlers: {
    readonly onTouchMove: (event: TouchEvent<HTMLElement>) => void;
    readonly onTouchStart: (event: TouchEvent<HTMLElement>) => void;
  };
} {
  const { inputRef, submitQuery } = params;
  const touchOriginRef = useRef<{ x: number; y: number } | null>(null);

  const dismissKeyboard = useCallback(() => {
    const input = inputRef.current;
    if (
      input !== null &&
      input.ownerDocument.activeElement === input &&
      input.closest(SOFTWARE_KEYBOARD_OPEN_SELECTOR) !== null
    ) {
      input.blur();
    }
  }, [inputRef]);
  const onSubmitQuery = useCallback(() => {
    submitQuery();
    dismissKeyboard();
  }, [dismissKeyboard, submitQuery]);
  const onTouchStart = useCallback((event: TouchEvent<HTMLElement>) => {
    const touch = event.touches[0];
    touchOriginRef.current = touch
      ? { x: touch.clientX, y: touch.clientY }
      : null;
  }, []);
  const onTouchMove = useCallback(
    (event: TouchEvent<HTMLElement>) => {
      const { target } = event;
      const origin = touchOriginRef.current;
      const touch = event.touches[0];
      if (
        origin !== null &&
        touch !== undefined &&
        Math.hypot(touch.clientX - origin.x, touch.clientY - origin.y) >
          DRAG_TOLERANCE_PX &&
        target instanceof Element &&
        target.closest(SEARCH_TOOLBAR_SELECTOR) === null
      ) {
        dismissKeyboard();
      }
    },
    [dismissKeyboard],
  );

  return { onSubmitQuery, touchHandlers: { onTouchMove, onTouchStart } };
}
