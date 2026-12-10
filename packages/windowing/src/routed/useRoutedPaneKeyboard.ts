import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
} from "react";
import { handlePaneNavigationKeyDown } from "../keyboard/paneNavigation";
import {
  findVisibleNavRail,
  findVisiblePane,
  focusPaneTarget,
  isModalOrMenuTarget,
} from "../keyboard/paneTargets";
import {
  useLauncherNavigationActions,
  useLauncherNavigationState,
} from "../launcher/LauncherNavigationProvider";
import { useWindowBackActionValue } from "../window/WindowMenuContext";

const COARSE_POINTER_QUERY = "(pointer: coarse)";

function isCoarsePointer(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(COARSE_POINTER_QUERY).matches
  );
}

/**
 * Keyboard navigation and pinned-rail focus handoff for {@link RoutedPane}.
 *
 * When switching to a different app from the pinned tablet rail, tags the
 * pending handoff with the target `appId` so that after the active-app subtree
 * remounts, focus does not drop to `document.body` while letting child
 * auto-focus effects (like Explorer/Search/Calendar search boxes) win first,
 * ignoring stale or redirected remounts, and avoiding opening the software
 * keyboard on coarse-pointer hosts.
 */
export function useRoutedPaneKeyboard(params: {
  activeAppId: string;
  closeDrawer: () => void;
  pendingRailFocusAppIdRef: RefObject<string | null>;
  surfaceRef: RefObject<HTMLElement | null>;
}) {
  const { activeAppId, closeDrawer, pendingRailFocusAppIdRef, surfaceRef } =
    params;
  const { history } = useLauncherNavigationState();
  const { goBack, goForward } = useLauncherNavigationActions();
  const backAction = useWindowBackActionValue();

  // Parent effects run after child mount effects, so a newly mounted mini-app
  // that self-focuses (for example via useOpenSearchFocus) keeps focus; when
  // an app leaves focus on document.body (including while a lazy/Suspense
  // child is still loading, since <main tabIndex={-1}> is focusable), land it
  // inside the pane so Tab can immediately bounce back to the pinned drawer.
  useEffect(() => {
    const pendingAppId = pendingRailFocusAppIdRef.current;
    pendingRailFocusAppIdRef.current = null;
    if (pendingAppId !== activeAppId) {
      return;
    }
    const surface = surfaceRef.current;
    if (!surface) {
      return;
    }
    const navRail = findVisibleNavRail(surface);
    const content = findVisiblePane(surface, "content");
    if (!navRail || !content) {
      return;
    }
    const active = surface.ownerDocument.activeElement;
    if (
      active instanceof HTMLElement &&
      (surface.contains(active) || isModalOrMenuTarget(active))
    ) {
      return;
    }
    if (isCoarsePointer()) {
      focusPaneTarget(navRail);
    } else {
      focusPaneTarget(content);
    }
  }, [activeAppId, pendingRailFocusAppIdRef, surfaceRef]);

  const handleNavigateRail = useCallback(
    (targetAppId: string) => {
      closeDrawer();
      if (targetAppId === activeAppId) {
        pendingRailFocusAppIdRef.current = null;
        return;
      }
      pendingRailFocusAppIdRef.current = targetAppId;
      // Clear if navigation is blocked or settles without remounting the target
      // app so a later unrelated switch (e.g. browser Back) never consumes it.
      setTimeout(() => {
        if (pendingRailFocusAppIdRef.current === targetAppId) {
          pendingRailFocusAppIdRef.current = null;
        }
      }, 0);
    },
    [activeAppId, closeDrawer, pendingRailFocusAppIdRef],
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      handlePaneNavigationKeyDown(event, {
        canGoBack: backAction ? !backAction.disabled : history.canGoBack,
        canGoForward: history.canGoForward,
        onGoBack: backAction?.onClick ?? goBack,
        onGoForward: goForward,
        root: surfaceRef.current,
      });
    },
    [
      backAction,
      goBack,
      goForward,
      history.canGoBack,
      history.canGoForward,
      surfaceRef,
    ],
  );

  return { handleKeyDown, handleNavigateRail };
}
