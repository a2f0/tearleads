import { type ReactNode, useEffect, useId, useRef } from "react";
import type { RoutedLayoutTier } from "../launcher/useRoutedLayoutTier";
import {
  SidebarResizeHandle,
  useSidebarResize,
} from "../sidebar/SidebarResize";
import "./RoutedPaneSidebar.css";

const DEFAULT_WIDTH = 224;
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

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
  id,
  onClose,
}: {
  children: ReactNode;
  id: string;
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
        id={id}
        role="dialog"
        tabIndex={-1}
      >
        {children}
      </div>
    </>
  );
}

function RoutedPaneTabletSidebar({
  children,
  id,
}: {
  children: ReactNode;
  id: string;
}) {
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
        id={id}
        ref={resize.sidebarRef}
        style={resize.width === null ? undefined : { width: resize.width }}
        tabIndex={-1}
      >
        {children}
      </div>
      <SidebarResizeHandle
        className="routed-pane-sidebar-resize-handle"
        controls={id}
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
  id,
  onClose,
  tier,
}: {
  children: ReactNode;
  id?: string | undefined;
  onClose: () => void;
  tier: RoutedLayoutTier;
}) {
  const fallbackId = useId();
  const sidebarId = id ?? fallbackId;

  return tier === "mobile" ? (
    <RoutedPaneMobileSidebar id={sidebarId} onClose={onClose}>
      {children}
    </RoutedPaneMobileSidebar>
  ) : (
    <RoutedPaneTabletSidebar id={sidebarId}>{children}</RoutedPaneTabletSidebar>
  );
}
