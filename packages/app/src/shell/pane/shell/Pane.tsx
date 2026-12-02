import {
  DesktopWallpaper,
  type LauncherDefinition,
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
import { useAccountBootstrapProgress } from "../../../identity/useAccountBootstrapProgress";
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
import { useCryptoSession } from "../../../providers/crypto/CryptoSessionProvider";
import { AppFeatureFlagsProvider } from "../../../providers/feature-flags/AppFeatureFlagsProvider";
import { AppSystemTray } from "../../../tray-apps/AppSystemTray";
import { AppRoutedPane } from "../../layout/routed/AppRoutedPane";
import { TestSystemBanner } from "../../layout/TestSystemBanner";
import { usePublishIdentityLink, useRegisterUserId } from "../dual-pane";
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
  const { userId } = useCryptoSession();
  useRegisterUserId(userId);
  usePublishIdentityLink();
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
      <SystemMonitorProvider>
        <div className="pane-main">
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
      </SystemMonitorProvider>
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
  routedVisible = false,
  windowedVisible = true,
}: {
  active?: boolean | undefined;
  className: string;
  label?: string | undefined;
  // In routed mode only the single active pane shows the routed shell; the
  // other (always-mounted, runtime-bearing) panes render no surface.
  routedVisible?: boolean | undefined;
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
  // Swap only the leaf surface by mode; the provider stack above stays mounted
  // so the pane's runtime is never torn down when the layout toggles.
  let surface: ReactNode = <PaneInner className={className} label={label} />;
  if (navigationMode === "routed") {
    surface = routedVisible ? (
      <SystemMonitorProvider>
        <AppRoutedPane />
      </SystemMonitorProvider>
    ) : null;
  }

  // The app's launcher opens this pane's windows as the host profile says
  // (see AppHostProfile.windows). Only the active pane opens the app the URL
  // names, such as an incoming identity link, and only once it is shown.
  return (
    <AppFeatureFlagsProvider>
      <WindowingAppLauncher
        defaultWindowEnabled={windowedVisible}
        definition={launcher}
        routeWindowEnabled={windowedVisible && active}
      >
        <MiniAppBusProvider>
          <PaneMiniAppLauncherBridge active={active} launcher={launcher} />
          {surface}
        </MiniAppBusProvider>
      </WindowingAppLauncher>
    </AppFeatureFlagsProvider>
  );
}
