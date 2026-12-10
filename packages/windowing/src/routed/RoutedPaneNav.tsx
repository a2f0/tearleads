import { useId, useState } from "react";
import { useWindowingIcons } from "../icons/WindowingIcons";
import type { WindowingIcon } from "../icons/windowingIcon";
import { KEYBOARD_NAV_RAIL_ATTR } from "../keyboard/paneTargets";
import { useLauncherNavigationActions } from "../launcher/LauncherNavigationProvider";
import { useLauncherEntryMenu } from "../launcher/useLauncherEntryMenu";
import type { RoutedLayoutTier } from "../launcher/useRoutedLayoutTier";
import { classNames } from "./classNames";
import type { LauncherPlacement } from "./launcherPlacement";
import { RoutedPanePlacementButton } from "./RoutedPanePlacementButton";
import { RoutedPaneSheet } from "./RoutedPaneSheet";
import {
  isBrowserHandledNavClick,
  keepFocusInLauncher,
  useRoutedPaneNavItems,
} from "./routedPaneNavItems";
import { handleNavListKeyDown } from "./routedPaneNavKeyboard";
import "./RoutedPaneNav.css";

function RoutedPaneNavLink({
  appId,
  activeAppId,
  icon: LinkIcon,
  label,
  onFocusApp,
  onNavigate,
  tabIndex,
}: {
  appId: string;
  activeAppId: string;
  icon: WindowingIcon | undefined;
  label: string;
  onFocusApp: (appId: string) => void;
  onNavigate: (appId: string) => void;
  tabIndex: 0 | -1;
}) {
  const { getMiniAppHref, openMiniApp } = useLauncherNavigationActions();
  const open = () => {
    openMiniApp({ appId });
    onNavigate(appId);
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
        onFocus={() => onFocusApp(appId)}
        tabIndex={tabIndex}
      >
        {LinkIcon && <LinkIcon aria-hidden="true" size={20} />}
        <span className="routed-pane-nav-link-label">{label}</span>
      </a>
      {menu}
    </>
  );
}

function resolveRailTabStop(
  items: ReadonlyArray<{ readonly appId: string }>,
  focusedAppId: string | null,
  activeAppId: string,
): string | null {
  if (
    focusedAppId !== null &&
    items.some((item) => item.appId === focusedAppId)
  ) {
    return focusedAppId;
  }
  if (items.some((item) => item.appId === activeAppId)) {
    return activeAppId;
  }
  return items[0]?.appId ?? null;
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
  onNavigate: (appId: string) => void;
}) {
  const visibleNavItems = useRoutedPaneNavItems(appIds);
  const [focusedAppId, setFocusedAppId] = useState<string | null>(null);
  const activeTabStopAppId = resolveRailTabStop(
    visibleNavItems,
    focusedAppId,
    activeAppId,
  );

  return (
    <nav
      {...{ [KEYBOARD_NAV_RAIL_ATTR]: "true" }}
      aria-label="Apps"
      className="routed-pane-nav-panel"
      id={id}
      onBlur={(event) => {
        if (
          !(event.relatedTarget instanceof Node) ||
          !event.currentTarget.contains(event.relatedTarget)
        ) {
          setFocusedAppId(null);
        }
      }}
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
          onFocusApp={setFocusedAppId}
          onNavigate={onNavigate}
          tabIndex={appId === activeTabStopAppId ? 0 : -1}
        />
      ))}
    </nav>
  );
}

function RoutedPaneRailToggle({
  expanded,
  navPanelId,
  onToggle,
}: {
  expanded: boolean;
  navPanelId: string;
  onToggle: () => void;
}) {
  const { sidebarToggle: SidebarToggleIcon } = useWindowingIcons();
  const label = expanded
    ? "Collapse navigation rail"
    : "Expand navigation rail";

  return (
    <button
      aria-controls={expanded ? navPanelId : undefined}
      aria-expanded={expanded}
      aria-label={label}
      className="routed-pane-iconbutton routed-pane-rail-toggle"
      title={label}
      type="button"
      onClick={onToggle}
    >
      <SidebarToggleIcon aria-hidden="true" size={18} />
    </button>
  );
}

function RoutedPaneRail({
  activeAppId,
  allowLauncherPlacementToggle,
  appIds,
  launcherPlacement,
  navPanelId,
  onNavigateRail,
  onToggleLauncherPlacement,
  onToggleRail,
  railExpanded,
}: {
  activeAppId: string;
  allowLauncherPlacementToggle: boolean;
  appIds: ReadonlyArray<string>;
  launcherPlacement: LauncherPlacement;
  navPanelId: string;
  onNavigateRail: (appId: string) => void;
  onToggleLauncherPlacement: () => void;
  onToggleRail: () => void;
  railExpanded: boolean;
}) {
  return (
    <aside
      className={classNames(
        "routed-pane-rail",
        !railExpanded && "routed-pane-rail--collapsed",
      )}
      data-state={railExpanded ? "open" : "closed"}
    >
      <RoutedPaneRailToggle
        expanded={railExpanded}
        navPanelId={navPanelId}
        onToggle={onToggleRail}
      />
      {railExpanded && (
        <RoutedPaneNavPanel
          activeAppId={activeAppId}
          appIds={appIds}
          id={navPanelId}
          onNavigate={onNavigateRail}
        />
      )}
      {allowLauncherPlacementToggle && (
        <RoutedPanePlacementButton
          launcherPlacement={launcherPlacement}
          onToggle={onToggleLauncherPlacement}
        />
      )}
    </aside>
  );
}

/**
 * The navigation surface in its tier-appropriate container: a persistent
 * `<aside>` rail in tablet side mode, or a bottom sheet of launcher tiles (plus
 * dismiss scrim) on mobile and in tablet bottom mode.
 */
export function RoutedPaneNav({
  activeAppId,
  allowLauncherPlacementToggle = true,
  appIds,
  drawerOpen,
  keyboardResizesViewport,
  keyboardVisible,
  launcherPlacement,
  navPanelId,
  onCloseDrawer,
  onNavigateRail,
  onToggleLauncherPlacement,
  onToggleRail,
  railExpanded,
  sheetId,
  tier,
}: {
  activeAppId: string;
  allowLauncherPlacementToggle?: boolean | undefined;
  appIds: ReadonlyArray<string>;
  drawerOpen: boolean;
  /** Whether the host WebView resizes itself above the software keyboard. */
  keyboardResizesViewport: boolean;
  /** Whether a software keyboard covers the bottom of the viewport. */
  keyboardVisible: boolean;
  launcherPlacement: LauncherPlacement;
  navPanelId?: string | undefined;
  onCloseDrawer: () => void;
  onNavigateRail: (appId: string) => void;
  onToggleLauncherPlacement: () => void;
  onToggleRail: () => void;
  railExpanded: boolean;
  sheetId?: string | undefined;
  tier: RoutedLayoutTier;
}) {
  const fallbackIdPrefix = useId();

  if (tier === "tablet" && launcherPlacement === "side") {
    return (
      <RoutedPaneRail
        activeAppId={activeAppId}
        allowLauncherPlacementToggle={allowLauncherPlacementToggle}
        appIds={appIds}
        launcherPlacement={launcherPlacement}
        navPanelId={navPanelId ?? `${fallbackIdPrefix}-nav-panel`}
        onNavigateRail={onNavigateRail}
        onToggleLauncherPlacement={onToggleLauncherPlacement}
        onToggleRail={onToggleRail}
        railExpanded={railExpanded}
      />
    );
  }

  return (
    <RoutedPaneSheet
      activeAppId={activeAppId}
      allowLauncherPlacementToggle={allowLauncherPlacementToggle}
      appIds={appIds}
      drawerOpen={drawerOpen}
      keyboardResizesViewport={keyboardResizesViewport}
      keyboardVisible={keyboardVisible}
      launcherPlacement={launcherPlacement}
      onCloseDrawer={onCloseDrawer}
      onToggleLauncherPlacement={onToggleLauncherPlacement}
      sheetId={sheetId ?? `${fallbackIdPrefix}-sheet`}
      tier={tier}
    />
  );
}
