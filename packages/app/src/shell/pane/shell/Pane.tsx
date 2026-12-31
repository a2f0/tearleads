import {
  DesktopWallpaper,
  type LauncherDefinition,
  type LauncherPlacement,
  type LauncherRoutingMode,
  type MenuPosition,
  MiniAppWindow,
  useActiveLauncherRoute,
  useWindowingApp,
  useWindowStateData,
  WindowingAppLauncher,
} from "@tearleads/windowing";
import {
  type MouseEvent,
  type ReactNode,
  useCallback,
  useMemo,
  useState,
} from "react";
import { AccountBootstrapProgressPanel } from "../../../components/identity/AccountBootstrapProgressPanel";
import { LauncherMiniAppBoundary } from "../../../components/mini-app/MiniAppBoundary";
import { useAutoProvisioningStatus } from "../../../identity/autoProvisioningStatus";
import { useAccountBootstrapProgress } from "../../../identity/onboarding/useAccountBootstrapProgress";
import { createMiniAppLauncher } from "../../../mini-apps/registry";
import {
  MiniAppBusProvider,
  useMiniAppBusActions,
} from "../../../mini-apps/shared/bus/bus";
import { useRegisterMiniAppLauncher } from "../../../mini-apps/shared/launcher/miniAppLauncher";
import { SystemMonitorPinned } from "../../../mini-apps/system-monitor/SystemMonitorPinned";
import { SystemMonitorProvider } from "../../../mini-apps/system-monitor/SystemMonitorProvider";
import type { MiniAppId } from "../../../mini-apps/types";
import { useAppNavigationActions } from "../../../navigation/AppNavigationProvider";
import { useStartScreen } from "../../../navigation/StartScreenProvider";
import { AppFeatureFlagsProvider } from "../../../providers/feature-flags/AppFeatureFlagsProvider";
import { AppSystemTray } from "../../../tray-apps/AppSystemTray";
import { GroupKeyRefusalPaneBanner } from "../../layout/GroupKeyRefusalPaneBanner";
import { AppRoutedPane } from "../../layout/routed/AppRoutedPane";
import { SecurityIncidentPaneBanner } from "../../layout/SecurityIncidentPaneBanner";
import { StorageFullPaneBanner } from "../../layout/StorageFullPaneBanner";
import { TestSystemBanner } from "../../layout/TestSystemBanner";
import { PaneFooter } from "../footer/PaneFooter";
import "./Pane.css";
import { PaneDesktopIcons } from "./PaneDesktopIcons";
import { PaneMenu } from "./PaneMenu";

function PaneDesktopContents({ empty }: { empty: boolean }) {
  const { onboarding } = useAutoProvisioningStatus();
  const progress = useAccountBootstrapProgress();
  if (empty && onboarding && progress) {
    return (
      <div className="pane-onboarding">
        <AccountBootstrapProgressPanel progress={progress} />
      </div>
    );
  }
  return (
    <>
      <PaneDesktopIcons />
      <SystemMonitorPinned />
    </>
  );
}

function PaneInner({
  className,
  label,
}: {
  className: string;
  label?: string | undefined;
}) {
  const { openMiniApp } = useAppNavigationActions();
  const { windows } = useWindowStateData();
  const [contextMenu, setContextMenu] = useState<MenuPosition | null>(null);

  const handleContextMenu = useCallback((e: MouseEvent) => {
    e.preventDefault();
    setContextMenu({ x: e.clientX, y: e.clientY });
  }, []);

  const closeContextMenu = useCallback(() => setContextMenu(null), []);

  return (
    <section
      role="application"
      className={className}
      onContextMenu={handleContextMenu}
    >
      <div className="pane-main" tabIndex={-1}>
        <DesktopWallpaper />
        <PaneDesktopContents empty={windows.length === 0} />
        {windows.map((w) => (
          <MiniAppWindow
            key={w.id}
            AppBoundary={LauncherMiniAppBoundary}
            windowId={w.id}
          />
        ))}
      </div>
      <GroupKeyRefusalPaneBanner />
      <SecurityIncidentPaneBanner />
      <StorageFullPaneBanner />
      <TestSystemBanner />
      <PaneFooter
        onOpenStartMenuSettings={() =>
          openMiniApp({
            appId: "display-properties",
            pathSegments: ["start-menu"],
          })
        }
        label={label}
        tray={<AppSystemTray />}
      />
      {contextMenu && (
        <PaneMenu
          surface="desktop"
          position={contextMenu}
          onClose={closeContextMenu}
        />
      )}
    </section>
  );
}

// Publishes this pane's `openMiniApp` as the app-shell launcher while the pane
// is the active (visible) one, so shell chrome above the panes (the billing
// banner) can open a mini-app in it. Lives inside MiniAppBusProvider so it can
// read the bus; renders nothing.
function PaneMiniAppLauncherBridge({
  active,
  launcher,
}: {
  active: boolean;
  launcher: LauncherDefinition<MiniAppId>;
}) {
  const { openMiniApp } = useMiniAppBusActions();
  const activeRoute = useActiveLauncherRoute(launcher);
  useRegisterMiniAppLauncher(openMiniApp, active, activeRoute);
  return null;
}

export function Pane({
  active = false,
  className,
  label,
  routedClassName,
  routedHidden = false,
  routedLauncherPlacement,
  routedTaskbarStart,
  routedVisible = false,
  routing = "browser",
  windowedVisible = true,
}: {
  active?: boolean | undefined;
  className: string;
  label?: string | undefined;
  /** Host grid-placement class for the routed shell (never `.pane` flex styling). */
  routedClassName?: string | undefined;
  /** Hides a mounted routed shell (e.g. inactive peer on narrow screens). */
  routedHidden?: boolean | undefined;
  /** Fixes the routed tablet launcher placement (e.g. `"bottom"` in splits). */
  routedLauncherPlacement?: LauncherPlacement | undefined;
  /** Leading taskbar slot in routed mode (peer label or peer switcher). */
  routedTaskbarStart?: ReactNode;
  // In routed mode only mounted routed panes render the routed shell; inactive
  // browser-routed workspaces render no surface.
  routedVisible?: boolean | undefined;
  /** Where the launcher keeps routed history (`"memory"` for dual-pane demo). */
  routing?: LauncherRoutingMode | undefined;
  // Defers the default window until the workspace or split peer is visible.
  windowedVisible?: boolean | undefined;
}) {
  const { mode: navigationMode } = useWindowingApp();
  // The user's start screen is the routed home and the empty desktop's window.
  const { startAppId } = useStartScreen();
  const launcher = useMemo(
    () => createMiniAppLauncher(startAppId),
    [startAppId],
  );
  // Swap only the leaf surface by mode; the provider stack above (including
  // SystemMonitorProvider and the pane's runtime) stays mounted so switching
  // layouts never tears down in-flight work.
  let surface: ReactNode = <PaneInner className={className} label={label} />;
  if (navigationMode === "routed") {
    surface = routedVisible ? (
      <AppRoutedPane
        className={routedClassName}
        hidden={routedHidden}
        launcherPlacement={routedLauncherPlacement}
        taskbarStart={routedTaskbarStart}
      />
    ) : null;
  }

  // The app's launcher opens this pane's windows as the host profile says
  // (see AppHostProfile.windows). Only the active browser-routed pane opens
  // the app the URL names, such as an incoming identity link, once shown.
  return (
    <AppFeatureFlagsProvider>
      <WindowingAppLauncher
        defaultWindowEnabled={windowedVisible}
        definition={launcher}
        routeWindowEnabled={
          routing === "memory" ? false : windowedVisible && active
        }
        routing={routing}
      >
        <MiniAppBusProvider>
          <PaneMiniAppLauncherBridge active={active} launcher={launcher} />
          <SystemMonitorProvider>{surface}</SystemMonitorProvider>
        </MiniAppBusProvider>
      </WindowingAppLauncher>
    </AppFeatureFlagsProvider>
  );
}
