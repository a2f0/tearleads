import {
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useRef,
} from "react";
import type { WindowingIcon } from "../icons/windowingIcon";
import { useLauncherNavigationActions } from "../launcher/LauncherNavigationProvider";
import type { RoutedLayoutTier } from "../launcher/useRoutedLayoutTier";
import { classNames } from "./classNames";
import type { LauncherPlacement } from "./launcherPlacement";
import { RoutedPanePlacementButton } from "./RoutedPanePlacementButton";
import {
  isBrowserHandledNavClick,
  keepFocusInLauncher,
  useRoutedPaneNavItems,
} from "./routedPaneNavItems";
import { handleNavListKeyDown } from "./routedPaneNavKeyboard";
import { useMobileSheetDrag } from "./useMobileSheetDrag";

function RoutedPaneMobileNavTile({
  active,
  href,
  icon: TileIcon,
  label,
  onSelect,
}: {
  active: boolean;
  href: string;
  icon: WindowingIcon | undefined;
  label: string;
  onSelect: () => void;
}) {
  return (
    <a
      ref={keepFocusInLauncher}
      aria-current={active ? "page" : undefined}
      className={classNames(
        "routed-pane-sheet-tile",
        active && "routed-pane-sheet-tile--active",
      )}
      href={href}
      onClick={(event) => {
        if (isBrowserHandledNavClick(event)) {
          return;
        }
        event.preventDefault();
        onSelect();
      }}
    >
      {TileIcon && <TileIcon aria-hidden="true" size={32} />}
      <span className="routed-pane-sheet-tile-label">{label}</span>
    </a>
  );
}

/**
 * The bottom-sheet navigation: every routed mini-app as a grid of square
 * icon-and-label tiles (styled after Explorer's New Document screen). Like the
 * tablet rail it carries no per-app contextual actions. Selecting a tile
 * navigates and dismisses.
 */
function RoutedPaneMobileNav({
  activeAppId,
  appIds,
  onNavigate,
}: {
  activeAppId: string;
  appIds: ReadonlyArray<string>;
  onNavigate: () => void;
}) {
  const { getMiniAppHref, openMiniApp } = useLauncherNavigationActions();
  const visibleNavItems = useRoutedPaneNavItems(appIds);

  return (
    <nav
      aria-label="Apps"
      className="routed-pane-sheet-grid"
      onKeyDown={(event) =>
        handleNavListKeyDown(event, "a.routed-pane-sheet-tile", true)
      }
    >
      {visibleNavItems.map(({ appId, icon, label }) => (
        <RoutedPaneMobileNavTile
          key={appId}
          active={activeAppId === appId}
          href={getMiniAppHref(appId)}
          icon={icon}
          label={label}
          onSelect={() => {
            openMiniApp({ appId });
            onNavigate();
          }}
        />
      ))}
    </nav>
  );
}

function RoutedPaneMobileSheetHandle({
  dragging,
  onClick,
  onPointerDown,
}: {
  dragging: boolean;
  onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      aria-label="Dismiss menu"
      className="routed-pane-sheet-handle"
      data-dragging={dragging ? "true" : "false"}
      type="button"
      onClick={onClick}
      onPointerDown={onPointerDown}
    >
      <span aria-hidden="true" />
    </button>
  );
}

export function RoutedPaneSheet({
  activeAppId,
  allowLauncherPlacementToggle,
  appIds,
  drawerOpen,
  launcherPlacement,
  onCloseDrawer,
  onToggleLauncherPlacement,
  sheetId,
  tier,
}: {
  activeAppId: string;
  allowLauncherPlacementToggle: boolean;
  appIds: ReadonlyArray<string>;
  drawerOpen: boolean;
  launcherPlacement: LauncherPlacement;
  onCloseDrawer: () => void;
  onToggleLauncherPlacement: () => void;
  sheetId: string;
  tier: RoutedLayoutTier;
}) {
  const sheetRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!drawerOpen) {
      return;
    }
    const sheet = sheetRef.current;
    const tile = sheet?.querySelector<HTMLElement>(
      '.routed-pane-sheet-tile[aria-current="page"]',
    );
    (
      tile ??
      sheet?.querySelector<HTMLElement>(".routed-pane-sheet-tile") ??
      sheet?.querySelector<HTMLButtonElement>(".routed-pane-sheet-handle")
    )?.focus();
  }, [drawerOpen]);

  const mobileSheetDrag = useMobileSheetDrag({
    drawerOpen,
    onClose: onCloseDrawer,
  });

  return (
    <>
      {drawerOpen && (
        <button
          aria-label="Close menu"
          className="routed-pane-scrim"
          type="button"
          onClick={onCloseDrawer}
        />
      )}
      <aside
        aria-hidden={!drawerOpen}
        className="routed-pane-sheet"
        ref={sheetRef}
        data-dragging={mobileSheetDrag.dragging ? "true" : "false"}
        data-open={drawerOpen ? "true" : "false"}
        id={sheetId}
        style={
          drawerOpen && mobileSheetDrag.dragOffset > 0
            ? { transform: `translateY(${mobileSheetDrag.dragOffset}px)` }
            : undefined
        }
      >
        <div className="routed-pane-sheet-header">
          <RoutedPaneMobileSheetHandle
            dragging={mobileSheetDrag.dragging}
            onClick={mobileSheetDrag.handleClick}
            onPointerDown={mobileSheetDrag.handlePointerDown}
          />
          {tier === "tablet" && allowLauncherPlacementToggle && (
            <RoutedPanePlacementButton
              launcherPlacement={launcherPlacement}
              onToggle={onToggleLauncherPlacement}
            />
          )}
        </div>
        <RoutedPaneMobileNav
          activeAppId={activeAppId}
          appIds={appIds}
          onNavigate={onCloseDrawer}
        />
      </aside>
    </>
  );
}
