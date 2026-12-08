import { type MouseEvent as ReactMouseEvent, useMemo } from "react";
import type { WindowingIcon } from "../icons/windowingIcon";
import { useLauncherNavigationState } from "../launcher/LauncherNavigationProvider";

export interface RoutedPaneNavItem {
  appId: string;
  icon: WindowingIcon | undefined;
  label: string;
  /** The app's title, which the launcher search also matches. */
  title: string;
}

// The launcher entries, in the order given, labeled from the definition.
export function useRoutedPaneNavItems(
  appIds: ReadonlyArray<string>,
): ReadonlyArray<RoutedPaneNavItem> {
  const { definition } = useLauncherNavigationState();
  return useMemo(
    () =>
      appIds.flatMap((appId) => {
        const app = definition.apps[appId];
        return app
          ? [
              {
                appId,
                icon: app.icon,
                label: app.iconLabel ?? app.title,
                title: app.title,
              },
            ]
          : [];
      }),
    [appIds, definition],
  );
}

// Let the browser handle modified clicks (Cmd/Ctrl/Shift/Alt + click,
// middle-click) so the href still opens in a new tab/window; only intercept
// a plain left-click for in-app navigation.
export function isBrowserHandledNavClick(
  event: ReactMouseEvent<HTMLAnchorElement>,
): boolean {
  return (
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  );
}

// A storage event can remove a focused launcher entry while the menu is open.
export function keepFocusInLauncher(link: HTMLAnchorElement | null) {
  if (!link) return;
  return () => {
    const focused = link.ownerDocument.activeElement;
    const popupId = link.getAttribute("aria-controls");
    const popup = popupId ? link.ownerDocument.getElementById(popupId) : null;
    if (!focused || (focused !== link && !popup?.contains(focused))) return;
    const launcher = link.closest("aside");
    queueMicrotask(() => {
      if (
        focused.isConnected ||
        !launcher?.isConnected ||
        launcher.getAttribute("aria-hidden") === "true" ||
        link.ownerDocument.activeElement !== link.ownerDocument.body
      )
        return;
      (
        launcher.querySelector<HTMLElement>("a[href]") ??
        launcher.querySelector("button")
      )?.focus();
    });
  };
}
