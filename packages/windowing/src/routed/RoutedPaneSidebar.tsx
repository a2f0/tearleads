import { type ReactNode, useEffect, useRef } from "react";
import type { RoutedLayoutTier } from "../launcher/useRoutedLayoutTier";
import {
  SidebarResizeHandle,
  useSidebarResize,
} from "../sidebar/SidebarResize";
import "./RoutedPaneSidebar.css";

const DEFAULT_WIDTH = 224;
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
// The routed shell renders one sidebar per page; the app bar's toggle names it.
export const ROUTED_PANE_SIDEBAR_ID = "routed-pane-sidebar";

function getResizeContainer(sidebar: HTMLElement) {
  // The app bar spans sidebar + content in both launcher placements. Its width
  // also changes when the side launcher expands, even if the viewport does not.
  return (
    sidebar
      .closest(".routed-pane")
      ?.querySelector<HTMLElement>(".routed-pane-appbar") ?? null
  );
}

function RoutedPaneMobileSidebar({
  children,
  onClose,
}: {
  children: ReactNode;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    const target =
      dialog.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ?? dialog;
    target.focus();
  }, []);

  return (
    <>
      <button
        aria-label="Close sidebar"
        className="routed-pane-scrim"
        type="button"
        onClick={onClose}
      />
      <div
        ref={dialogRef}
        aria-label="Sidebar"
        aria-modal="true"
        className="routed-pane-sidebar"
        id={ROUTED_PANE_SIDEBAR_ID}
        role="dialog"
        tabIndex={-1}
      >
        {children}
      </div>
    </>
  );
}

function RoutedPaneTabletSidebar({ children }: { children: ReactNode }) {
  const resize = useSidebarResize({
    defaultWidth: DEFAULT_WIDTH,
    initialWidth: null,
    getResizeContainer,
  });

  return (
    <div className="routed-pane-sidebar-frame">
      <div
        className="routed-pane-sidebar"
        data-keyboard-pane="sidebar"
        id={ROUTED_PANE_SIDEBAR_ID}
        ref={resize.sidebarRef}
        style={resize.width === null ? undefined : { width: resize.width }}
        tabIndex={-1}
      >
        {children}
      </div>
      <SidebarResizeHandle
        className="routed-pane-sidebar-resize-handle"
        controls={ROUTED_PANE_SIDEBAR_ID}
        currentWidth={resize.resolvedWidth}
        maxWidth={resize.maxWidth}
        onKeyDown={resize.handleKeyDown}
        onPointerDown={resize.handlePointerDown}
      />
    </div>
  );
}

export function RoutedPaneSidebar({
  children,
  onClose,
  tier,
}: {
  children: ReactNode;
  onClose: () => void;
  tier: RoutedLayoutTier;
}) {
  return tier === "mobile" ? (
    <RoutedPaneMobileSidebar onClose={onClose}>
      {children}
    </RoutedPaneMobileSidebar>
  ) : (
    <RoutedPaneTabletSidebar>{children}</RoutedPaneTabletSidebar>
  );
}
