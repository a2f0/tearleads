import {
  useCurrentWindow,
  useMiniAppRouteSegments,
  useMiniAppRouteState,
  useWindowTitleBarAction,
  useWindowViewMenuItem,
} from "@tearleads/windowing";
import { useId, useLayoutEffect, useMemo, useState } from "react";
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

function useVisibleSystemMonitorTabs(): ReadonlyArray<SystemMonitorTab> {
  const { isDeveloperMode } = useSystemMonitor();
  const { manualSeeding } = useAppHostConfig().profile.features;
  return getSystemMonitorTabs(
    isDeveloperMode,
    manualSeeding || isDeveloperMode,
  );
}

/** The tab that opens for `requested`, which may be hidden from this user. */
function resolveSystemMonitorTab(
  requested: SystemMonitorTabId,
  visibleTabs: ReadonlyArray<SystemMonitorTab>,
): SystemMonitorTabId {
  return visibleTabs.some((tab) => tab.id === requested)
    ? requested
    : DEFAULT_SYSTEM_MONITOR_TAB;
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
  const { mode: navigationMode } = useAppNavigationState();
  const isRoutedShell = navigationMode === "routed";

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
            onClick: pinToDesktop,
          }
        : null,
    [canPin, isRoutedShell, pinToDesktop],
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
            onClick: pinToDesktop,
          }
        : null,
    [canPin, isRoutedShell, pinToDesktop],
  );
  useWindowViewMenuItem(pinMenuItem);
  useWindowViewMenuItem(developerModeViewMenuItem);
  useWindowTitleBarAction(pinTitleBarAction);
}

function SystemMonitorContent() {
  const { isDeveloperMode } = useSystemMonitor();
  const visibleTabs = useVisibleSystemMonitorTabs();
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
  const activeTab = resolveSystemMonitorTab(requestedActiveTab, visibleTabs);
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

// Reports this window to the pane's placement, which decides whether the
// window or the pinned monitor stays, and closes the window if it is not the
// one. Returns whether the window shows the monitor. The routed shell has no
// window, and always shows it. Layout effects keep a window that closes from
// being painted.
function useSystemMonitorWindow(): boolean {
  const { isPinned, placement, windowClosed, windowOpened } =
    useSystemMonitor();
  const closeWindow = useCurrentWindow()?.close;
  const isInWindow = closeWindow !== undefined;
  const { pathSegments } = useMiniAppRouteSegments("system-monitor");
  const tab = resolveSystemMonitorTab(
    parseSystemMonitorRouteSegments(pathSegments),
    useVisibleSystemMonitorTabs(),
  );
  // Kept from the first render: a later tab is not what the window opened for.
  const [openedAtTab] = useState(tab);

  useLayoutEffect(() => {
    if (!isInWindow) return;
    windowOpened(openedAtTab);
    return windowClosed;
  }, [isInWindow, openedAtTab, windowClosed, windowOpened]);

  const isClosing = placement.status === "pinned-closing";
  useLayoutEffect(() => {
    if (isClosing) closeWindow?.();
  }, [closeWindow, isClosing]);

  return !isInWindow || !isPinned;
}

export function SystemMonitorApp() {
  if (!useSystemMonitorWindow()) return null;

  return (
    <LocalKeyringUnlockGate
      appName="System Monitor"
      requireLocalIdentity={false}
    >
      <SystemMonitorContent />
    </LocalKeyringUnlockGate>
  );
}
