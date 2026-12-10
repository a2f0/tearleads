import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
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
 * Keeps a per-mount remembered content focus target so bouncing `Tab` from
 * the right content pane to the pinned tablet rail and back returns to the
 * same control (for example a search box or active item). When switching to a
 * different app from the pinned rail, ensures focus does not drop to
 * `document.body` after the active-app subtree remounts, while letting child
 * auto-focus effects (like Explorer/Search/Calendar search boxes) win first
 * and avoiding opening the software keyboard on coarse-pointer hosts.
 */
export function useRoutedPaneKeyboard(params: {
  activeAppId: string;
  closeDrawer: () => void;
  pendingRailFocusRef: RefObject<boolean>;
  surfaceRef: RefObject<HTMLElement | null>;
}) {
  const { activeAppId, closeDrawer, pendingRailFocusRef, surfaceRef } = params;
  const { history } = useLauncherNavigationState();
  const { goBack, goForward } = useLauncherNavigationActions();
  const backAction = useWindowBackActionValue();
  const lastContentTargetRef = useRef<HTMLElement | null>(null);

  // Parent effects run after child mount effects, so a newly mounted mini-app
  // that self-focuses (for example via useOpenSearchFocus) keeps focus; when
  // an app leaves focus on document.body, land it inside the pane so Tab can
  // immediately bounce back to the pinned left drawer.
  useEffect(() => {
    if (!pendingRailFocusRef.current) {
      return;
    }
    pendingRailFocusRef.current = false;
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
  }, [pendingRailFocusRef, surfaceRef]);

  const handleNavigateRail = useCallback(
    (targetAppId: string) => {
      closeDrawer();
      if (targetAppId !== activeAppId) {
        pendingRailFocusRef.current = true;
      }
    },
    [activeAppId, closeDrawer, pendingRailFocusRef],
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      handlePaneNavigationKeyDown(event, {
        canGoBack: backAction ? !backAction.disabled : history.canGoBack,
        canGoForward: history.canGoForward,
        lastContentTargetRef,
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
