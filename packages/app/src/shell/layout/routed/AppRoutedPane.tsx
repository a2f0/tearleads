import { TearleadsLogo } from "@tearleads/ui";
import { type LauncherPlacement, RoutedPane } from "@tearleads/windowing";
import { type ReactNode, useMemo } from "react";
import { LauncherMiniAppBoundary } from "../../../components/mini-app/MiniAppBoundary";
import { ROUTED_MINI_APP_NAV_ITEMS } from "../../../mini-apps/catalog";
import { useVisibleMiniAppItems } from "../../../mini-apps/shared/launcher/useVisibleMiniAppItems";
import { SystemMonitorPinned } from "../../../mini-apps/system-monitor/SystemMonitorPinned";
import type { MiniAppId } from "../../../mini-apps/types";
import { useAppNavigationActions } from "../../../navigation/AppNavigationProvider";
import { useAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import { AppSystemTray } from "../../../tray-apps/AppSystemTray";
import { GroupKeyRefusalPaneBanner } from "../GroupKeyRefusalPaneBanner";
import { SecurityIncidentPaneBanner } from "../SecurityIncidentPaneBanner";
import { StorageFullPaneBanner } from "../StorageFullPaneBanner";
import { TestSystemBanner } from "../TestSystemBanner";
import "./AppRoutedPane.css";

const LAUNCHER_PLACEMENT_STORAGE_KEY = "tearleads.launcher.placement";

/** The security alerts, then the test-system warning, over the taskbar. */
function renderAboveTaskbar({ keyboardVisible }: { keyboardVisible: boolean }) {
  return (
    <>
      <GroupKeyRefusalPaneBanner hidden={keyboardVisible} />
      <SecurityIncidentPaneBanner hidden={keyboardVisible} />
      <StorageFullPaneBanner hidden={keyboardVisible} />
      <TestSystemBanner hidden={keyboardVisible} />
    </>
  );
}

interface AppRoutedPaneProps {
  className?: string | undefined;
  hidden?: boolean | undefined;
  launcherPlacement?: LauncherPlacement | undefined;
  taskbarStart?: ReactNode;
}

/**
 * The windowing package's routed shell with the app's chrome: the Tearleads
 * logo as its menu button, the system tray's apps in the taskbar's tray, the
 * pinned System Monitor above the active app, and the security-incident alert
 * and test-system warning above the taskbar. The launcher offers only the
 * mini-apps the session may see.
 */
export function AppRoutedPane({
  className,
  hidden,
  launcherPlacement,
  taskbarStart,
}: AppRoutedPaneProps) {
  const { openMiniApp } = useAppNavigationActions();
  const { subscribeKeyboardVisibility } = useAppHostConfig();
  const visibleNavItems = useVisibleMiniAppItems(ROUTED_MINI_APP_NAV_ITEMS);
  const appIds = useMemo<ReadonlyArray<MiniAppId>>(
    () => visibleNavItems.map(({ appId }) => appId),
    [visibleNavItems],
  );

  return (
    <RoutedPane
      AppBoundary={LauncherMiniAppBoundary}
      appIds={appIds}
      className={className}
      contentTop={<SystemMonitorPinned />}
      hidden={hidden}
      launcherPlacement={launcherPlacement}
      launcherPlacementStorageKey={LAUNCHER_PLACEMENT_STORAGE_KEY}
      onOpenStartMenuSettings={() =>
        openMiniApp({
          appId: "display-properties",
          pathSegments: ["start-menu"],
        })
      }
      menuIcon={<TearleadsLogo />}
      renderAboveTaskbar={renderAboveTaskbar}
      subscribeKeyboardVisibility={subscribeKeyboardVisibility}
      taskbarStart={taskbarStart}
      taskbarTray={<AppSystemTray />}
    />
  );
}
