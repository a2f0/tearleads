import { ROUTED_TABLET_QUERY } from "@tearleads/windowing";

const noop = () => undefined;

/**
 * Mocks `data-navigation-mode` and `window.matchMedia` for routed/windowed
 * layout tier tests, returning a restore function.
 */
export function mockExplorerLayout(options?: {
  navigationMode?: "routed" | "windowed";
  tablet?: boolean;
}): () => void {
  const mode = options?.navigationMode ?? "routed";
  const isTablet = options?.tablet ?? false;
  const hadOwnMatchMedia = Object.hasOwn(window, "matchMedia");
  const previousDescriptor = Object.getOwnPropertyDescriptor(
    window,
    "matchMedia",
  );
  const previousMode = document.documentElement.getAttribute(
    "data-navigation-mode",
  );

  document.documentElement.setAttribute("data-navigation-mode", mode);
  const stub = (query: string): MediaQueryList =>
    ({
      matches: query === ROUTED_TABLET_QUERY && isTablet,
      media: query,
      onchange: null,
      addEventListener: noop,
      removeEventListener: noop,
      addListener: noop,
      removeListener: noop,
      dispatchEvent: () => false,
    }) as MediaQueryList;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: stub,
  });

  return () => {
    if (previousMode === null) {
      document.documentElement.removeAttribute("data-navigation-mode");
    } else {
      document.documentElement.setAttribute(
        "data-navigation-mode",
        previousMode,
      );
    }
    if (hadOwnMatchMedia && previousDescriptor) {
      Object.defineProperty(window, "matchMedia", previousDescriptor);
    } else {
      Reflect.deleteProperty(window, "matchMedia");
    }
  };
}

/**
 * Overrides `HTMLElement.prototype.clientWidth` in happy-dom (which has no
 * layout engine) so width-driven compact table folding can be exercised.
 */
export function mockExplorerFrameWidth(width: number): () => void {
  const previousDescriptor = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientWidth",
  );
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => width,
  });
  return () => {
    if (previousDescriptor) {
      Object.defineProperty(
        HTMLElement.prototype,
        "clientWidth",
        previousDescriptor,
      );
    }
  };
}

/** Runs registered restore callbacks in LIFO order and clears the array. */
export function restoreAllLifo(restorers: Array<() => void>): void {
  while (restorers.length > 0) {
    restorers.pop()?.();
  }
}
