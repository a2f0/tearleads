import {
  type RefObject,
  useCallback,
  useEffect,
  useReducer,
  useRef,
} from "react";
import type { RoutedLayoutTier } from "../launcher/useRoutedLayoutTier";
import type { LauncherPlacement } from "./launcherPlacement";
import {
  initialRoutedPaneOverlaysState,
  isRoutedDrawerOpen,
  isRoutedSidebarExpanded,
  transitionRoutedPaneOverlays,
} from "./routedPaneOverlaysMachine";

export function invertBoolean(value: boolean): boolean {
  return !value;
}

function belongsToOtherRoutedPane(
  node: EventTarget | null,
  surface: HTMLElement | null,
): boolean {
  if (!(node instanceof Element)) {
    return false;
  }
  const pane = node.closest(".routed-pane");
  return pane !== null && pane !== surface;
}

// Listen on `window` (bubble phase) so any in-app modal or menu listening on
// `document` handles Escape first and calls `preventDefault()`, preventing a
// background shell overlay from stealing Escape or focus underneath a dialog.
// Ignore events owned by another mounted routed pane or while this pane is
// hidden, so side-by-side panes dismiss only their own active overlay; when
// focus rests on `document.body`, the first visible pane with an open overlay
// consumes Escape via `preventDefault()` so at most one overlay closes per key
// press.
function useEscapeToDismissOverlay(
  open: boolean,
  onDismiss: () => void,
  surfaceRef: RefObject<HTMLElement | null>,
) {
  useEffect(() => {
    if (!open) {
      return;
    }
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) {
        return;
      }
      const surface = surfaceRef.current;
      if (surface?.hidden) {
        return;
      }
      if (
        belongsToOtherRoutedPane(event.target, surface) ||
        belongsToOtherRoutedPane(document.activeElement, surface)
      ) {
        return;
      }
      event.preventDefault();
      onDismiss();
    };
    window.addEventListener("keydown", dismissOnEscape);
    return () => window.removeEventListener("keydown", dismissOnEscape);
  }, [onDismiss, open, surfaceRef]);
}

/**
 * The sidebar and the launcher sheet: whether each is open, and the actions
 * that open, close, and move them. Dismissing a mobile overlay returns focus
 * to the button that opened it (the taskbar menu button or app-bar sidebar
 * toggle).
 */
export function useRoutedPaneOverlays({
  hasSidebar,
  initialSidebarExpanded,
  launcherPlacement,
  navigationRailExpanded,
  onToggleLauncherPlacement,
  surfaceRef,
  tier,
}: {
  hasSidebar: boolean;
  initialSidebarExpanded: () => boolean;
  launcherPlacement: LauncherPlacement;
  navigationRailExpanded: boolean;
  onToggleLauncherPlacement: (wasOpen: boolean) => void;
  surfaceRef: RefObject<HTMLElement | null>;
  tier: RoutedLayoutTier;
}) {
  const [overlayState, dispatch] = useReducer(
    transitionRoutedPaneOverlays,
    initialSidebarExpanded,
    (init) => initialRoutedPaneOverlaysState(init()),
  );
  const sidebarExpanded = isRoutedSidebarExpanded(overlayState);
  const drawerOpen = isRoutedDrawerOpen(overlayState);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const sidebarButtonRef = useRef<HTMLButtonElement>(null);

  const toggleSidebar = useCallback(
    () => dispatch({ tier, type: "toggle-sidebar" }),
    [tier],
  );
  const closeSidebar = useCallback(
    () => dispatch({ type: "close-sidebar" }),
    [],
  );
  const dismissSidebar = useCallback(() => {
    dispatch({ type: "close-sidebar" });
    sidebarButtonRef.current?.focus();
  }, []);
  const toggleDrawer = useCallback(
    () => dispatch({ tier, type: "toggle-drawer" }),
    [tier],
  );
  const closeDrawer = useCallback(() => dispatch({ type: "close-drawer" }), []);
  const dismissDrawer = useCallback(() => {
    dispatch({ type: "close-drawer" });
    menuButtonRef.current?.focus();
  }, []);

  useEscapeToDismissOverlay(drawerOpen, dismissDrawer, surfaceRef);
  useEscapeToDismissOverlay(
    tier === "mobile" && hasSidebar && sidebarExpanded,
    dismissSidebar,
    surfaceRef,
  );

  const moveLauncher = () => {
    const wasOpen =
      launcherPlacement === "side" ? navigationRailExpanded : drawerOpen;
    dispatch({
      open: launcherPlacement === "side" && wasOpen,
      tier,
      type: "set-drawer-open",
    });
    menuButtonRef.current?.focus();
    onToggleLauncherPlacement(wasOpen);
  };

  // Reset tier-specific overlays when crossing the mobile/tablet breakpoint
  // (resize / rotation).
  const initialTierRef = useRef(tier);
  useEffect(() => {
    if (initialTierRef.current === tier) {
      return;
    }
    initialTierRef.current = tier;
    dispatch({ tier, type: "tier-changed" });
  }, [tier]);

  return {
    closeDrawer,
    closeSidebar,
    dismissDrawer,
    dismissSidebar,
    drawerOpen,
    menuButtonRef,
    moveLauncher,
    sidebarButtonRef,
    sidebarExpanded,
    toggleDrawer,
    toggleSidebar,
  };
}
