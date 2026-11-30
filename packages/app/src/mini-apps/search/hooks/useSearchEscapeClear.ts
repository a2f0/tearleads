import {
  KEYBOARD_COMPOSITE_ATTR,
  KEYBOARD_COMPOSITE_HEADER_ATTR,
} from "@tearleads/windowing";
import { type HTMLAttributes, type KeyboardEvent, useRef } from "react";

// Escape in table or grid header chrome belongs to the window, which returns
// focus to the active result. Keep this in step with windowing's
// `isCompositeHeaderChrome`; Search.escape.test.tsx fails if they diverge.
const RESULT_HEADER_CHROME_SELECTOR = `[${KEYBOARD_COMPOSITE_HEADER_ATTR}="true"], [${KEYBOARD_COMPOSITE_ATTR}="true"] thead`;

function isClearQueryEscape(event: KeyboardEvent<HTMLElement>): boolean {
  return (
    event.key === "Escape" &&
    !event.defaultPrevented &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    !(
      event.target instanceof Element &&
      event.target.closest(RESULT_HEADER_CHROME_SELECTOR) !== null
    )
  );
}

/**
 * Escape clears the query from anywhere in the Search panel, such as a focused
 * result, not only from the search box, unless a menu or header control
 * already used it. Clearing unmounts the results, so focus returns to the
 * search box. Spread `panelProps` on the panel and pass `queryInputRef` to the
 * search box.
 */
export function useSearchEscapeClear(
  query: string,
  setQuery: (value: string) => void,
) {
  const queryInputRef = useRef<HTMLInputElement | null>(null);
  const panelProps: Pick<HTMLAttributes<HTMLElement>, "onKeyDown"> = {
    onKeyDown: (event) => {
      if (query.length === 0 || !isClearQueryEscape(event)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setQuery("");
      queryInputRef.current?.focus();
    },
  };
  return { panelProps, queryInputRef };
}
