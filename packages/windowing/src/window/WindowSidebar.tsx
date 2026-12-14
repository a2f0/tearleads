import type { PropsWithChildren, Ref } from "react";
import {
  SidebarResizeHandle,
  useSidebarResize,
} from "../sidebar/SidebarResize";
import "./WindowSidebar.css";

const DEFAULT_WIDTH = 160;

function WindowSidebarPane({
  defaultWidth,
  sidebar,
}: {
  defaultWidth: number;
  sidebar?: React.ReactNode;
}) {
  const resize = useSidebarResize({ defaultWidth });

  return (
    <>
      <div
        className="window-sidebar"
        data-keyboard-pane="sidebar"
        ref={resize.sidebarRef}
        style={{ width: resize.width ?? defaultWidth }}
        tabIndex={-1}
      >
        {sidebar}
      </div>
      <SidebarResizeHandle
        className="window-sidebar-handle"
        currentWidth={resize.resolvedWidth}
        maxWidth={resize.maxWidth}
        onKeyDown={resize.handleKeyDown}
        onPointerDown={resize.handlePointerDown}
      />
    </>
  );
}

export function WindowSidebar({
  className = "window-sidebar-layout",
  contentRef,
  defaultWidth = DEFAULT_WIDTH,
  showSidebar = true,
  sidebar,
  children,
}: PropsWithChildren<{
  className?: string;
  contentRef?: Ref<HTMLDivElement> | undefined;
  defaultWidth?: number;
  showSidebar?: boolean;
  sidebar?: React.ReactNode;
}>) {
  return (
    <div className={className}>
      {showSidebar ? (
        <WindowSidebarPane defaultWidth={defaultWidth} sidebar={sidebar} />
      ) : null}
      {/* Focusable only to script (`tabIndex={-1}`): the overlay host is where
          focus lands when an overlay outlives the control that opened it. The
          `null` placeholder at slot 0 keeps this content element in a stable
          tree position across `showSidebar` toggles so window children never
          unmount or lose state. */}
      <div
        className={
          showSidebar ? "window-sidebar-content" : "window-body-content"
        }
        data-keyboard-pane="content"
        ref={contentRef}
        tabIndex={-1}
      >
        <div
          className={
            showSidebar
              ? "window-sidebar-content-scroll"
              : "window-body-content-scroll"
          }
        >
          {children}
        </div>
      </div>
    </div>
  );
}
