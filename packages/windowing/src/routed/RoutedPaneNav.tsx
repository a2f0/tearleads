import { SidebarSimpleIcon } from "@phosphor-icons/react/dist/csr/SidebarSimple";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useMemo,
  useRef,
} from "react";
import type { WindowingIcon } from "../icons/windowingIcon";
import {
  useLauncherNavigationActions,
  useLauncherNavigationState,
} from "../launcher/LauncherNavigationProvider";
import { useLauncherEntryMenu } from "../launcher/useLauncherEntryMenu";
import type { RoutedLayoutTier } from "../launcher/useRoutedLayoutTier";
import { classNames } from "./classNames";
import type { LauncherPlacement } from "./launcherPlacement";
import { RoutedPanePlacementButton } from "./RoutedPanePlacementButton";
import { useMobileSheetDrag } from "./useMobileSheetDrag";
import "./RoutedPaneNav.css";

export const ROUTED_PANE_NAV_PANEL_ID = "routed-pane-nav-panel";
export const ROUTED_PANE_SHEET_ID = "routed-pane-sheet";

interface RoutedPaneNavItem {
  appId: string;
  icon: WindowingIcon | undefined;
  label: string;
}

// The launcher entries, in the order given, labeled from the definition.
function useRoutedPaneNavItems(
  appIds: ReadonlyArray<string>,
): ReadonlyArray<RoutedPaneNavItem> {
  const { definition } = useLauncherNavigationState();
  return useMemo(
    () =>
      appIds.flatMap((appId) => {
        const app = definition.apps[appId];
        return app
          ? [{ appId, icon: app.icon, label: app.iconLabel ?? app.title }]
          : [];
      }),
    [appIds, definition],
  );
}

// Let the browser handle modified clicks (Cmd/Ctrl/Shift/Alt + click,
// middle-click) so the href still opens in a new tab/window; only intercept
// a plain left-click for in-app navigation.
function isBrowserHandledNavClick(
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
function keepFocusInLauncher(link: HTMLAnchorElement | null) {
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

function RoutedPaneNavLink({
  appId,
  activeAppId,
  icon: LinkIcon,
  label,
  onNavigate,
}: {
  appId: string;
  activeAppId: string;
  icon: WindowingIcon | undefined;
  label: string;
  onNavigate: () => void;
}) {
  const { getMiniAppHref, openMiniApp } = useLauncherNavigationActions();
  const open = () => {
    openMiniApp({ appId });
    onNavigate();
  };
  const { menu, triggerProps } = useLauncherEntryMenu(LinkIcon, open);

  return (
    <>
      <a
        {...triggerProps}
        ref={keepFocusInLauncher}
        aria-current={activeAppId === appId ? "page" : undefined}
        className={classNames(
          "routed-pane-nav-link",
          activeAppId === appId && "routed-pane-nav-link--active",
        )}
        href={getMiniAppHref(appId)}
        onClick={(event) => {
          if (isBrowserHandledNavClick(event)) return;
          event.preventDefault();
          open();
        }}
      >
        {LinkIcon && <LinkIcon aria-hidden="true" size={20} />}
        <span className="routed-pane-nav-link-label">{label}</span>
      </a>
      {menu}
    </>
  );
}

function handleNavListKeyDown(
  event: ReactKeyboardEvent<HTMLElement>,
  selector: string,
  allowHorizontal: boolean,
) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
    return;
  }
  const links = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>(selector),
  );
  if (links.length <= 1) {
    return;
  }
  const current =
    event.target instanceof HTMLElement ? links.indexOf(event.target) : -1;
  if (current < 0) {
    return;
  }

  let nextIndex: number;
  switch (event.key) {
    case "ArrowDown":
      nextIndex = (current + 1) % links.length;
      break;
    case "ArrowUp":
      nextIndex = (current - 1 + links.length) % links.length;
      break;
    case "ArrowRight":
      if (!allowHorizontal) return;
      nextIndex = (current + 1) % links.length;
      break;
    case "ArrowLeft":
      if (!allowHorizontal) return;
      nextIndex = (current - 1 + links.length) % links.length;
      break;
    case "Home":
      nextIndex = 0;
      break;
    case "End":
      nextIndex = links.length - 1;
      break;
    default:
      return;
  }

  const next = links[nextIndex];
  if (!next) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  next.focus();
}

/**
 * The tablet rail's navigation surface: an icon-and-label link per routed
 * mini-app. System commands and per-app file/view actions belong to the app bar
 * toolbar at the top of the shell.
 */
function RoutedPaneNavPanel({
  activeAppId,
  appIds,
  id,
  onNavigate,
}: {
  activeAppId: string;
  appIds: ReadonlyArray<string>;
  id: string;
  onNavigate: () => void;
}) {
  const visibleNavItems = useRoutedPaneNavItems(appIds);
  return (
    <nav
      aria-label="Apps"
      className="routed-pane-nav-panel"
      id={id}
      onKeyDown={(event) =>
        handleNavListKeyDown(event, "a.routed-pane-nav-link", false)
      }
    >
      {visibleNavItems.map(({ appId, icon, label }) => (
        <RoutedPaneNavLink
          key={appId}
          activeAppId={activeAppId}
          appId={appId}
          icon={icon}
          label={label}
          onNavigate={onNavigate}
        />
      ))}
    </nav>
  );
}

function RoutedPaneRailToggle({
  expanded,
  onToggle,
}: {
  expanded: boolean;
  onToggle: () => void;
}) {
  const label = expanded
    ? "Collapse navigation rail"
    : "Expand navigation rail";

  return (
    <button
      aria-controls={expanded ? ROUTED_PANE_NAV_PANEL_ID : undefined}
      aria-expanded={expanded}
      aria-label={label}
      className="routed-pane-iconbutton routed-pane-rail-toggle"
      title={label}
      type="button"
      onClick={onToggle}
    >
      <SidebarSimpleIcon aria-hidden="true" size={18} />
    </button>
  );
}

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

/**
 * The navigation surface in its tier-appropriate container: a persistent
 * `<aside>` rail in tablet side mode, or a bottom sheet of launcher tiles (plus
 * dismiss scrim) on mobile and in tablet bottom mode.
 */
export function RoutedPaneNav({
  activeAppId,
  appIds,
  drawerOpen,
  launcherPlacement,
  onCloseDrawer,
  onNavigateRail,
  onToggleLauncherPlacement,
  onToggleRail,
  railExpanded,
  tier,
}: {
  activeAppId: string;
  appIds: ReadonlyArray<string>;
  drawerOpen: boolean;
  launcherPlacement: LauncherPlacement;
  onCloseDrawer: () => void;
  onNavigateRail: () => void;
  onToggleLauncherPlacement: () => void;
  onToggleRail: () => void;
  railExpanded: boolean;
  tier: RoutedLayoutTier;
}) {
  const sheetRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (drawerOpen && (tier === "mobile" || launcherPlacement === "bottom")) {
      const sheet = sheetRef.current;
      const tile = sheet?.querySelector<HTMLElement>(
        '.routed-pane-sheet-tile[aria-current="page"]',
      );
      (
        tile ??
        sheet?.querySelector<HTMLElement>(".routed-pane-sheet-tile") ??
        sheet?.querySelector<HTMLButtonElement>(".routed-pane-sheet-handle")
      )?.focus();
    }
  }, [drawerOpen, launcherPlacement, tier]);

  const mobileSheetDrag = useMobileSheetDrag({
    drawerOpen:
      (tier === "mobile" || launcherPlacement === "bottom") && drawerOpen,
    onClose: onCloseDrawer,
  });

  if (tier === "tablet" && launcherPlacement === "side") {
    return (
      <aside
        className={classNames(
          "routed-pane-rail",
          !railExpanded && "routed-pane-rail--collapsed",
        )}
        data-state={railExpanded ? "open" : "closed"}
      >
        <RoutedPaneRailToggle expanded={railExpanded} onToggle={onToggleRail} />
        {railExpanded && (
          <RoutedPaneNavPanel
            activeAppId={activeAppId}
            appIds={appIds}
            id={ROUTED_PANE_NAV_PANEL_ID}
            onNavigate={onNavigateRail}
          />
        )}
        <RoutedPanePlacementButton
          launcherPlacement={launcherPlacement}
          onToggle={onToggleLauncherPlacement}
        />
      </aside>
    );
  }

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
        id={ROUTED_PANE_SHEET_ID}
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
          {tier === "tablet" && (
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
