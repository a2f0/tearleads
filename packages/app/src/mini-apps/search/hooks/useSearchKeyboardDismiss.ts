import { type RefObject, type TouchEvent, useCallback } from "react";

// The phone shell's mark while a software keyboard covers part of it. It stays
// closed for a hardware keyboard, whose user keeps the focused box and its
// ArrowDown into the results.
const SOFTWARE_KEYBOARD_OPEN_SELECTOR = '[data-keyboard="open"]';
const SEARCH_TOOLBAR_SELECTOR = ".search-toolbar";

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
  readonly onTouchMove: (event: TouchEvent<HTMLElement>) => void;
} {
  const { inputRef, submitQuery } = params;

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
  const onTouchMove = useCallback(
    (event: TouchEvent<HTMLElement>) => {
      const { target } = event;
      if (
        target instanceof Element &&
        target.closest(SEARCH_TOOLBAR_SELECTOR) === null
      ) {
        dismissKeyboard();
      }
    },
    [dismissKeyboard],
  );

  return { onSubmitQuery, onTouchMove };
}
