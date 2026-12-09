// A new window stays hidden until it is laid out, a frame or two after it
// mounts. Past this, a window that never took focus is not the front one.
export const HOST_FOCUS_WAIT_MS = 2000;

export function isElementHidden(element: HTMLElement): boolean {
  if (typeof element.checkVisibility === "function") {
    return !element.checkVisibility({ visibilityProperty: true });
  }
  const view = element.ownerDocument.defaultView;
  return view?.getComputedStyle(element).visibility === "hidden";
}

/**
 * Waits for a focusable pane host (a newly opened or unfocused window) to take
 * focus, invoking `onFocus` when it does and `onSettled` once either focused or
 * timed out. Returns a cleanup function that cancels the listener and timer.
 */
export function waitForHostFocus(
  host: HTMLElement,
  options: {
    readonly onFocus: () => void;
    readonly onSettled: () => void;
    readonly waitMs?: number | undefined;
  },
): () => void {
  const { onFocus, onSettled, waitMs = HOST_FOCUS_WAIT_MS } = options;
  const settle = () => {
    host.removeEventListener("focus", handleHostFocus);
    window.clearTimeout(timer);
    onSettled();
  };
  function handleHostFocus(event: FocusEvent) {
    if (event.target === host) {
      onFocus();
      settle();
    }
  }
  host.addEventListener("focus", handleHostFocus);
  const timer = window.setTimeout(settle, waitMs);
  return () => {
    host.removeEventListener("focus", handleHostFocus);
    window.clearTimeout(timer);
  };
}
