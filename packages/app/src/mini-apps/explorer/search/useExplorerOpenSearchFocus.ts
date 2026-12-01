import { type RefObject, useEffect, useEffectEvent } from "react";
import { focusSearchQueryInput } from "../../shared/search/focusSearchQueryInput";
import { isFocusInExplorerPopup } from "../detail/item-views/explorerItemList";

// A window, or the routed shell's pane: whatever holds one app's focus.
const PANE_HOST_SELECTOR = '[data-keyboard-pane-host="true"]';

// A new window stays hidden until it is laid out, a frame or two after it
// mounts. Past this, a window that never took focus is not the front one.
export const OPEN_SEARCH_FOCUS_WAIT_MS = 2000;

function isHidden(input: HTMLInputElement): boolean {
  if (typeof input.checkVisibility === "function") {
    return !input.checkVisibility({ visibilityProperty: true });
  }
  const view = input.ownerDocument.defaultView;
  return view?.getComputedStyle(input).visibility === "hidden";
}

// Focus on the page, in this box's own window, or outside every window (a
// launcher menu, a desktop icon) may move to the box. Focus another window or
// a dialog or popup menu holds stays put.
function mayTakeFocus(input: HTMLInputElement, host: Element | null): boolean {
  const doc = input.ownerDocument;
  const active = doc.activeElement;
  if (!(active instanceof HTMLElement) || active === doc.body) {
    return true;
  }
  if (isFocusInExplorerPopup(doc)) {
    return false;
  }
  const activeHost = active.closest(PANE_HOST_SELECTOR);
  return activeHost === null || activeHost === host;
}

/**
 * Focuses the search box of the folder Explorer opens on, once. A box in a
 * window that is still hidden cannot take focus, so it waits for the window to
 * focus itself, which the window system does only for the front window once it
 * shows, and then takes that focus. `onConsumed` runs when the request is
 * settled, whether or not the box took focus.
 */
export function useExplorerOpenSearchFocus(
  inputRef: RefObject<HTMLInputElement | null>,
  requested: boolean | undefined,
  onConsumed: (() => void) | undefined,
): void {
  const consume = useEffectEvent(() => onConsumed?.());

  useEffect(() => {
    if (!requested) {
      return;
    }
    const input = inputRef.current;
    const host = input?.closest<HTMLElement>(PANE_HOST_SELECTOR) ?? null;
    if (!input || !host || !isHidden(input)) {
      if (input && mayTakeFocus(input, host)) {
        focusSearchQueryInput(input);
      }
      consume();
      return;
    }

    const settle = () => {
      host.removeEventListener("focus", takeWindowFocus);
      window.clearTimeout(timer);
      consume();
    };
    function takeWindowFocus(event: FocusEvent) {
      if (event.target === host) {
        focusSearchQueryInput(inputRef.current);
        settle();
      }
    }
    host.addEventListener("focus", takeWindowFocus);
    const timer = window.setTimeout(settle, OPEN_SEARCH_FOCUS_WAIT_MS);
    return () => {
      host.removeEventListener("focus", takeWindowFocus);
      window.clearTimeout(timer);
    };
  }, [inputRef, requested]);
}
