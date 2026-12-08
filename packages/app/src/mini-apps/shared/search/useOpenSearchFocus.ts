import { KEYBOARD_PANE_HOST_ATTR } from "@tearleads/windowing";
import {
  type RefObject,
  useCallback,
  useEffect,
  useEffectEvent,
  useState,
} from "react";
import { isFocusInPopup } from "../popupFocus";
import { focusSearchQueryInput } from "./focusSearchQueryInput";

// A window, or the routed shell's pane: whatever holds one app's focus.
const PANE_HOST_SELECTOR = `[${KEYBOARD_PANE_HOST_ATTR}="true"]`;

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
// system gives only the front window once shown. A dialog or popup menu keeps
// focus.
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
  if (isHidden(input)) {
    return "on-window-focus";
  }
  const active = doc.activeElement;
  if (active === null || active === doc.body || active === host) {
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
  }, [inputRef, openingFocus, requested]);
}
