import {
  KEYBOARD_PANE_ATTR,
  KEYBOARD_PANE_HOST_ATTR,
} from "@tearleads/windowing";
import {
  type RefObject,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useState,
} from "react";
import {
  HOST_FOCUS_WAIT_MS,
  isElementHidden,
  waitForHostFocus,
} from "../hostFocusWait";
import { isFocusInPopup } from "../popupFocus";
import { focusSearchQueryInput } from "./focusSearchQueryInput";

// A window, or the routed shell's pane: whatever holds one app's focus.
const PANE_HOST_SELECTOR = `[${KEYBOARD_PANE_HOST_ATTR}="true"]`;
const CONTENT_PANE_SELECTOR = `[${KEYBOARD_PANE_ATTR}="content"]`;

// A new window stays hidden until it is laid out, a frame or two after it
// mounts. Past this, a window that never took focus is not the front one.
export const OPEN_SEARCH_FOCUS_WAIT_MS = HOST_FOCUS_WAIT_MS;

type OpenSearchFocusMove = "now" | "on-window-focus" | "never";

// On a touch-first device, focusing the box raises the on-screen keyboard
// over the view the app just opened on, so the box waits for a tap there.
function isTouchFirst(doc: Document): boolean {
  return doc.defaultView?.matchMedia?.("(pointer: coarse)").matches === true;
}

// The box takes focus at once only from the page, its own window, or the
// element that held focus as the app opened (a nav link or a desktop icon),
// unless that element sits in another window: focus anywhere else was moved
// there since. It then waits for its window to take focus, which the window
// system gives only the front window once shown. A dialog, a popup menu or the
// open launcher sheet keeps focus.
function decideOpenSearchFocus(
  input: HTMLInputElement,
  host: Element | null,
  openingFocus: Element | null,
): OpenSearchFocusMove {
  const doc = input.ownerDocument;
  if (doc.activeElement === input) {
    return "now";
  }
  if (isTouchFirst(doc) || isFocusInPopup(doc)) {
    return "never";
  }
  if (isElementHidden(input)) {
    return "on-window-focus";
  }
  const active = doc.activeElement;
  if (
    active === null ||
    active === doc.body ||
    active === host ||
    active === input.closest(CONTENT_PANE_SELECTOR)
  ) {
    return "now";
  }
  const activeHost = active.closest(PANE_HOST_SELECTOR);
  return active === openingFocus && (activeHost === null || activeHost === host)
    ? "now"
    : "on-window-focus";
}

export interface OpenSearchFocusRequest {
  readonly onConsumed: (() => void) | undefined;
  /** The element that held focus when the app opened. */
  readonly openingFocus: Element | null | undefined;
  readonly requested: boolean | undefined;
}

// Settling drops the opening element, so a closed launcher is not kept alive.
type OpenSearchFocusRequestState =
  | { readonly openingFocus: Element | null; readonly status: "pending" }
  | { readonly status: "settled" };

/**
 * A mini-app's one-shot request to focus its search box, made as it opens:
 * call it above any gate the app waits behind, so `openingFocus` is the
 * element focused as the app opened and content remounted later, as on a
 * workspace switch, does not ask again.
 */
export function useOpenSearchFocusRequest(): OpenSearchFocusRequest {
  const [state, setState] = useState<OpenSearchFocusRequestState>(() => ({
    openingFocus:
      typeof document === "undefined" ? null : document.activeElement,
    status: "pending",
  }));
  const onConsumed = useCallback(() => setState({ status: "settled" }), []);
  return state.status === "pending"
    ? { onConsumed, openingFocus: state.openingFocus, requested: true }
    : { onConsumed, openingFocus: null, requested: false };
}

// Arrow keys on a tab strip show each tab's view as they pass it, and must
// keep moving along the strip. A clicked tab hands focus on: browsers leave
// `:focus-visible` off it.
function isArrowingAcrossTabs(doc: Document): boolean {
  const active = doc.activeElement;
  return (
    active?.getAttribute("role") === "tab" && active.matches(":focus-visible")
  );
}

/**
 * Focuses the search box of a view opened inside a running mini-app, as the
 * view mounts, unless focus sits in another window, a dialog, a popup menu or
 * the open launcher sheet, or is moving along a tab strip. A layout effect, so
 * a closing menu that opened the view finds focus already moved and does not
 * take it back to its trigger. A window opening on the view is still hidden,
 * so the box waits a short while for the focus the window is given once it
 * shows.
 */
export function useViewSearchFocus(
  inputRef: RefObject<HTMLInputElement | null>,
  requested: boolean,
): void {
  useLayoutEffect(() => {
    const input = inputRef.current;
    // A box in use keeps its caret.
    if (!requested || !input || input.ownerDocument.activeElement === input) {
      return undefined;
    }
    const host = input.closest<HTMLElement>(PANE_HOST_SELECTOR);
    const opener = input.ownerDocument.activeElement;
    const move = decideOpenSearchFocus(input, host, opener);
    if (move === "now" && !isArrowingAcrossTabs(input.ownerDocument)) {
      focusSearchQueryInput(input);
    }
    if (
      move !== "on-window-focus" ||
      !host?.hasAttribute("tabindex") ||
      !isElementHidden(input)
    ) {
      return undefined;
    }
    return waitForHostFocus(host, {
      onFocus: () => focusSearchQueryInput(inputRef.current),
      onSettled: () => undefined,
    });
  }, [inputRef, requested]);
}

/**
 * Focuses the search box a mini-app opens with, once. A box whose window is
 * still hidden, or behind focus the user has moved elsewhere, waits a short
 * while for its window to be focused and then takes that focus.
 * `onConsumed` runs when the request is settled, whether or not the box took
 * focus.
 */
export function useOpenSearchFocus(
  inputRef: RefObject<HTMLInputElement | null>,
  request: OpenSearchFocusRequest,
): void {
  const { openingFocus = null, requested } = request;
  const consume = useEffectEvent(() => request.onConsumed?.());

  useEffect(() => {
    if (!requested) {
      return;
    }
    const input = inputRef.current;
    const host = input?.closest<HTMLElement>(PANE_HOST_SELECTOR) ?? null;
    const move = input
      ? decideOpenSearchFocus(input, host, openingFocus)
      : "never";
    if (move === "now") {
      focusSearchQueryInput(input);
    }
    // Only a window can be focused; the routed shell's pane never is, so a
    // box there gives up at once rather than wait for nothing.
    if (move !== "on-window-focus" || !host?.hasAttribute("tabindex")) {
      consume();
      return;
    }

    return waitForHostFocus(host, {
      onFocus: () => focusSearchQueryInput(inputRef.current),
      onSettled: consume,
      waitMs: OPEN_SEARCH_FOCUS_WAIT_MS,
    });
  }, [inputRef, openingFocus, requested]);
}
