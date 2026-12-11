import {
  useCurrentWindow,
  useMiniAppRouteState,
  useWindowTitleBarAction,
  useWindowViewMenuItem,
} from "@tearleads/windowing";
import { useCallback, useId, useLayoutEffect, useMemo, useState } from "react";
import { PushPinIcon } from "../../components/icons/themedIcons";
import {
  MiniAppRoot,
  type MiniAppTabDescriptor,
  MiniAppTabList,
  MiniAppTabPanel,
} from "../../components/mini-app/MiniAppLayout";
import { useNetworkModeContextMenu } from "../../components/shared/NetworkModeContextMenu";
import { useAppNavigationState } from "../../navigation/AppNavigationProvider";
import { useAppHostConfig } from "../../providers/host/AppHostConfigProvider";
import { PaneStatus } from "../../shell/pane/status/PaneStatus";
import { LocalKeyringUnlockGate } from "../shared/gates/LocalKeyringUnlockGate";
import "./SystemMonitor.css";
import { SystemMonitorEnvironment } from "./environment/SystemMonitorEnvironment";
import { SystemMonitorFeatureFlags } from "./feature-flags/SystemMonitorFeatureFlags";
import { SystemMonitorLogTab } from "./log/SystemMonitorLog";
import { useSystemMonitorCopyReportAction } from "./report/useSystemMonitorCopyReportAction";
import { useSystemMonitorReport } from "./report/useSystemMonitorReport";
import { SystemMonitorRequests } from "./requests/SystemMonitorRequests";
import {
  DEFAULT_SYSTEM_MONITOR_TAB,
  formatSystemMonitorRouteSegments,
  parseSystemMonitorRouteSegments,
  type SystemMonitorTabId,
} from "./routes";
import { useSystemMonitor } from "./SystemMonitorProvider";
import { SystemMonitorSecurity } from "./security/SystemMonitorSecurity";
import { SystemMonitorSeed } from "./seed/SystemMonitorSeed";

type SystemMonitorTab = MiniAppTabDescriptor<SystemMonitorTabId>;

const BASE_SYSTEM_MONITOR_TABS: ReadonlyArray<SystemMonitorTab> = [
  { id: "logs", label: "Logs" },
  { id: "status", label: "Status" },
  { id: "requests", label: "API Requests" },
  { id: "security", label: "Security" },
  { id: "environment", label: "Environment" },
];

function getSystemMonitorTabs(
  isDeveloperMode: boolean,
  showSeedTab: boolean,
): ReadonlyArray<SystemMonitorTab> {
  return [
    ...BASE_SYSTEM_MONITOR_TABS,
    ...(isDeveloperMode
      ? [{ id: "feature-flags" as const, label: "Feature Flags" }]
      : []),
    ...(showSeedTab ? [{ id: "seed" as const, label: "Seed" }] : []),
  ];
}

function isVisibleSystemMonitorTab(
  tabId: SystemMonitorTabId,
  tabs: ReadonlyArray<SystemMonitorTab>,
): boolean {
  return tabs.some((tab) => tab.id === tabId);
}

function renderSystemMonitorTabPanel(activeTab: SystemMonitorTabId) {
  switch (activeTab) {
    case "requests":
      return <SystemMonitorRequests />;
    case "environment":
      return <SystemMonitorEnvironment />;
    case "feature-flags":
      return <SystemMonitorFeatureFlags />;
    case "security":
      return <SystemMonitorSecurity />;
    case "seed":
      return <SystemMonitorSeed />;
    case "status":
      return <PaneStatus />;
    case "logs":
      return <SystemMonitorLogTab />;
  }
}

const PIN_TO_DESKTOP_LABEL = "Pin to Desktop";
const ENABLE_DEVELOPER_MODE_LABEL = "Enable Developer Mode";
const DISABLE_DEVELOPER_MODE_LABEL = "Disable Developer Mode";

const SYSTEM_MONITOR_TABS_LABEL = "System Monitor sections";

function useSystemMonitorChromeActions() {
  const { canPin, isDeveloperMode, pinToDesktop, toggleDeveloperMode } =
    useSystemMonitor();
  const currentWindow = useCurrentWindow();
  const { mode: navigationMode } = useAppNavigationState();
  const isRoutedShell = navigationMode === "routed";

  const handlePin = useCallback(() => {
    pinToDesktop();
    currentWindow?.close();
  }, [currentWindow, pinToDesktop]);

  // Surface the pin action only where a pane-level SystemMonitorProvider is
  // mounted and the app is using the windowed shell. Routed mobile and tablet
  // layouts do not have a desktop surface to pin the monitor to.
  // Memoized so the registrations keep a stable identity across renders.
  const pinMenuItem = useMemo(
    () =>
      canPin && !isRoutedShell
        ? {
            id: "system-monitor-pin",
            label: PIN_TO_DESKTOP_LABEL,
            onClick: handlePin,
          }
        : null,
    [canPin, handlePin, isRoutedShell],
  );
  const developerModeLabel = isDeveloperMode
    ? DISABLE_DEVELOPER_MODE_LABEL
    : ENABLE_DEVELOPER_MODE_LABEL;
  const developerModeViewMenuItem = useMemo(
    () =>
      canPin && !isRoutedShell
        ? {
            id: "system-monitor-developer-mode",
            label: developerModeLabel,
            onClick: toggleDeveloperMode,
            priority: -10,
          }
        : null,
    [canPin, developerModeLabel, isRoutedShell, toggleDeveloperMode],
  );
  const pinTitleBarAction = useMemo(
    () =>
      canPin && !isRoutedShell
        ? {
            icon: <PushPinIcon aria-hidden size={14} />,
            id: "system-monitor-pin",
            label: PIN_TO_DESKTOP_LABEL,
            onClick: handlePin,
          }
        : null,
    [canPin, handlePin, isRoutedShell],
  );
  useWindowViewMenuItem(pinMenuItem);
  useWindowViewMenuItem(developerModeViewMenuItem);
  useWindowTitleBarAction(pinTitleBarAction);
}

function SystemMonitorContent() {
  const { isDeveloperMode } = useSystemMonitor();
  const { manualSeeding } = useAppHostConfig().profile.features;
  const visibleTabs = getSystemMonitorTabs(
    isDeveloperMode,
    manualSeeding || isDeveloperMode,
  );
  const [localActiveTab, setLocalActiveTab] = useState<SystemMonitorTabId>(
    DEFAULT_SYSTEM_MONITOR_TAB,
  );
  const { route: requestedActiveTab, setRoute: setActiveTab } =
    useMiniAppRouteState({
      appId: "system-monitor",
      formatRouteSegments: formatSystemMonitorRouteSegments,
      localRoute: localActiveTab,
      parseRouteSegments: parseSystemMonitorRouteSegments,
      setLocalRoute: setLocalActiveTab,
    });
  const activeTab = isVisibleSystemMonitorTab(requestedActiveTab, visibleTabs)
    ? requestedActiveTab
    : DEFAULT_SYSTEM_MONITOR_TAB;
  const idPrefix = useId();
  const networkContextMenu = useNetworkModeContextMenu();
  // Feature flags reach the report only when developer mode surfaces their tab,
  // so a report covers exactly the tabs the user could see.
  const buildReport = useSystemMonitorReport({
    includeFeatureFlags: isDeveloperMode,
  });
  useSystemMonitorCopyReportAction(buildReport);
  useSystemMonitorChromeActions();

  return (
    <MiniAppRoot
      className="system-monitor"
      onContextMenu={networkContextMenu.handleContextMenu}
    >
      <MiniAppTabList
        activeTab={activeTab}
        idPrefix={idPrefix}
        label={SYSTEM_MONITOR_TABS_LABEL}
        leading
        onSelect={setActiveTab}
        tabs={visibleTabs}
      />
      <MiniAppTabPanel
        activeTab={activeTab}
        className="system-monitor-tab-panel"
        idPrefix={idPrefix}
      >
        {renderSystemMonitorTabPanel(activeTab)}
      </MiniAppTabPanel>
      {networkContextMenu.contextMenu}
    </MiniAppRoot>
  );
}

// The pinned monitor is the pane's one monitor. The Start menu unpins it
// before opening a window; a window opened any other way, such as for the
// app's URL, finds the monitor already on the desktop and closes. Closing in a
// layout effect keeps the window from being painted.
function useCloseWindowWhilePinned(): boolean {
  const { isPinned } = useSystemMonitor();
  const closeWindow = useCurrentWindow()?.close;
  const closing = isPinned && closeWindow !== undefined;

  useLayoutEffect(() => {
    if (closing) closeWindow();
  }, [closeWindow, closing]);

  return closing;
}

export function SystemMonitorApp() {
  if (useCloseWindowWhilePinned()) return null;

  return (
    <LocalKeyringUnlockGate
      appName="System Monitor"
      requireLocalIdentity={false}
    >
      <SystemMonitorContent />
    </LocalKeyringUnlockGate>
  );
}
