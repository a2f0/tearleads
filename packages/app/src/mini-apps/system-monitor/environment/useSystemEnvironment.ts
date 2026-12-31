import { isEngineSyncRetrying } from "@tearleads/client-sdk/engine-workflows";
import { useOptionalTheme } from "@tearleads/windowing";
import { useMemo } from "react";
import { useApiVersion } from "../../../providers/api/useApiVersion";
import { useOptionalEngineHost } from "../../../providers/engine/EngineProvider";
import { useOptionalAppRuntimeLifecycle } from "../../../providers/engine/runtime/AppRuntimeLifecycleProvider";
import {
  useEngineSyncStatus,
  useOptionalEngineSlice,
} from "../../../providers/engine/useEngineSlice";
import { useAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import { useDeviceFirstRuntimeSlice } from "../../../stores/device-first/DeviceFirstProvider";
import {
  applyHighEntropyHints,
  formatIdentity,
  parseOsFromUserAgent,
  UNKNOWN_ENVIRONMENT_VALUE,
} from "../../../utils/userAgentOs";
import { parseBrowserFromUserAgent } from "./environment";
import {
  readCpuCores,
  readDeviceMemory,
  readDevicePixelRatio,
  readLanguage,
  readScreenLabel,
  readTimeZone,
  readTouchSupport,
  readUserAgent,
  useHighEntropyHints,
  useNativeBuildNumber,
  useOsColorScheme,
  useReducedMotion,
  useStorageEstimateLabel,
  useViewportLabel,
} from "./environmentSources";

export interface EnvironmentRow {
  readonly label: string;
  readonly value: string;
}

export const ENVIRONMENT_LABELS = {
  browser: "Browser",
  os: "OS",
  platform: "Platform",
  appVersion: "App Version",
  buildNumber: "Build Number",
  buildCommit: "Build Commit",
  apiUrl: "API URL",
  wsUrl: "WebSocket URL",
  apiVersion: "API Version",
  appTheme: "App Theme",
  osColorScheme: "OS Color Scheme",
  reducedMotion: "Reduced Motion",
  viewport: "Viewport",
  screen: "Screen",
  pixelRatio: "Pixel Ratio",
  language: "Language",
  timeZone: "Time Zone",
  cpuCores: "CPU Cores",
  deviceMemory: "Device Memory",
  touch: "Touch",
  storage: "Storage",
  rustEngine: "Rust Engine",
  rustEngineMonitor: "Rust Engine Monitor",
  userAgent: "User Agent",
} as const;

function formatReadyRustEngineLabel(
  runtimeSlice: ReturnType<typeof useOptionalEngineSlice<"runtime">>,
  systemMonitorSlice: ReturnType<
    typeof useOptionalEngineSlice<"system-monitor">
  >,
  syncStatus: ReturnType<typeof useEngineSyncStatus>,
): string {
  if (runtimeSlice?.status === "ready") {
    const { schemaVersion, tableCount, version } = runtimeSlice.state;
    const syncLifecycle = syncStatus?.lifecycle ?? runtimeSlice.state.lifecycle;
    const syncSegment = syncLifecycle ? ` · sync ${syncLifecycle}` : "";
    return `Ready (v${version} · schema v${schemaVersion} · ${tableCount} tables${syncSegment})`;
  }
  if (systemMonitorSlice?.status === "ready") {
    const { schemaVersion, tableCount, version } = systemMonitorSlice.state;
    const syncLifecycle =
      syncStatus?.lifecycle ??
      systemMonitorSlice.state.syncStatus?.lifecycle ??
      null;
    const syncSegment = syncLifecycle ? ` · sync ${syncLifecycle}` : "";
    return `Ready (v${version} · schema v${schemaVersion} · ${tableCount} tables${syncSegment})`;
  }
  return "Ready";
}

function formatRustEngineMonitorLabel(
  systemMonitorSlice: ReturnType<
    typeof useOptionalEngineSlice<"system-monitor">
  >,
  syncStatus: ReturnType<typeof useEngineSyncStatus>,
): string | null {
  if (systemMonitorSlice?.status !== "ready") {
    return null;
  }
  const {
    pausedOrganizationIds,
    recentIncidents,
    recentIntents,
    recentNotices,
  } = systemMonitorSlice.state;
  const activeSyncStatus = syncStatus ?? systemMonitorSlice.state.syncStatus;
  const retryingCount =
    activeSyncStatus && isEngineSyncRetrying(activeSyncStatus)
      ? Object.keys(activeSyncStatus.lastLaneErrors ?? {}).length
      : 0;
  const base = `${recentIntents.length} intents · ${recentNotices.length} notices · ${recentIncidents.length} incidents · ${pausedOrganizationIds.length} paused orgs`;
  return retryingCount > 0 ? `${base} · ${retryingCount} retrying lanes` : base;
}

function formatRustEngineLabel(
  runtimeLifecycle: ReturnType<typeof useOptionalAppRuntimeLifecycle>,
  engineHost: ReturnType<typeof useOptionalEngineHost>,
  runtimeSlice: ReturnType<typeof useOptionalEngineSlice<"runtime">>,
  systemMonitorSlice: ReturnType<
    typeof useOptionalEngineSlice<"system-monitor">
  >,
  syncStatus: ReturnType<typeof useEngineSyncStatus>,
  hasFactory: boolean,
): string {
  if (runtimeLifecycle) {
    switch (runtimeLifecycle.state.status) {
      case "locked":
        return "Locked";
      case "keyless":
        return engineHost?.available ? "Keyless" : "Unavailable";
      case "opening_engine":
        return "Opening";
      case "restoring_session":
        return "Restoring session";
      case "bootstrapping":
        return "Bootstrapping";
      case "error":
        return "Error";
      case "ready":
        return formatReadyRustEngineLabel(
          runtimeSlice,
          systemMonitorSlice,
          syncStatus,
        );
    }
  }
  if (engineHost === null) {
    return hasFactory ? "Available" : "Unavailable";
  }
  switch (engineHost.state.status) {
    case "ready":
      return formatReadyRustEngineLabel(
        runtimeSlice,
        systemMonitorSlice,
        syncStatus,
      );
    case "opening":
      return "Opening";
    case "deleting":
      return "Deleting";
    case "error":
      return "Error";
    case "idle":
      return engineHost.available ? "Available" : "Unavailable";
  }
}

/**
 * The Environment tab's contents as an ordered list of rows.
 *
 * Rows rather than a shaped object so the table and the support report render
 * from one definition: a field added here appears in both, in the same order,
 * with the same label, and neither can silently omit what the other shows.
 */
export function useSystemEnvironment(): ReadonlyArray<EnvironmentRow> {
  const hostConfig = useAppHostConfig();
  const runtimeLifecycle = useOptionalAppRuntimeLifecycle();
  const engineHost = useOptionalEngineHost();
  const runtimeSlice = useDeviceFirstRuntimeSlice();
  const systemMonitorSlice = useOptionalEngineSlice("system-monitor");
  const syncStatus = useEngineSyncStatus();
  const theme = useOptionalTheme();
  const osColorScheme = useOsColorScheme();
  const reducedMotion = useReducedMotion();
  const viewport = useViewportLabel();
  const storage = useStorageEstimateLabel();
  const buildNumber = useNativeBuildNumber(hostConfig.readNativeBuildNumber);
  const highEntropyHints = useHighEntropyHints();
  const apiVersion = useApiVersion();

  const buildInfo = hostConfig.buildInfo;
  const { apiBaseUrl, wsUrl } = hostConfig;
  const activeTheme = theme?.activeTheme.id;
  const { platformVersion } = highEntropyHints;
  const rustEngineLabel = formatRustEngineLabel(
    runtimeLifecycle,
    engineHost,
    runtimeSlice,
    systemMonitorSlice,
    syncStatus,
    hostConfig.createEngineClient !== undefined,
  );
  const rustEngineMonitorLabel = formatRustEngineMonitorLabel(
    systemMonitorSlice,
    syncStatus,
  );

  return useMemo(() => {
    const userAgent = readUserAgent();
    const browser = parseBrowserFromUserAgent(userAgent);
    const os = applyHighEntropyHints(parseOsFromUserAgent(userAgent), {
      platformVersion,
    });

    return [
      { label: ENVIRONMENT_LABELS.browser, value: formatIdentity(browser) },
      { label: ENVIRONMENT_LABELS.os, value: formatIdentity(os) },
      {
        label: ENVIRONMENT_LABELS.platform,
        value: buildInfo.target,
      },
      {
        label: ENVIRONMENT_LABELS.appVersion,
        value: buildInfo.version,
      },
      // The native build number (Android versionCode / iOS CFBundleVersion),
      // distinct from App Version above: fastlane bumps it per store upload while
      // the marketing version holds steady, so it is what pins a bug report to an
      // exact build. Only the native shells can read it; elsewhere it is unknown.
      { label: ENVIRONMENT_LABELS.buildNumber, value: buildNumber },
      {
        label: ENVIRONMENT_LABELS.buildCommit,
        value: buildInfo.commit,
      },
      // The backend endpoints the shell was built to reach. Both are inlined at
      // build time (VITE_API_BASE_URL and friends), so a release built without
      // them silently falls back to the localhost dev default — which on a
      // device is the phone itself, so every request and the events socket fail
      // and the app reads as offline. Surfacing them turns that misconfiguration
      // from an invisible failure into a one-glance diagnosis.
      { label: ENVIRONMENT_LABELS.apiUrl, value: apiBaseUrl },
      { label: ENVIRONMENT_LABELS.wsUrl, value: wsUrl },
      // The API build that answered most recently, from its version header: the
      // commit count it was built from, so a higher number is a newer deploy.
      // Unknown until the first response, and for an API run from source.
      {
        label: ENVIRONMENT_LABELS.apiVersion,
        value:
          apiVersion === null ? UNKNOWN_ENVIRONMENT_VALUE : String(apiVersion),
      },
      // The app's own theme and the OS preference are reported separately
      // because they disagree routinely — the app theme is a stored user choice,
      // not a mirror of the OS — and "the app is dark but the OS is light" is
      // exactly the kind of thing a screenshot-less bug report hides.
      {
        label: ENVIRONMENT_LABELS.appTheme,
        value: activeTheme ?? UNKNOWN_ENVIRONMENT_VALUE,
      },
      { label: ENVIRONMENT_LABELS.osColorScheme, value: osColorScheme },
      { label: ENVIRONMENT_LABELS.reducedMotion, value: reducedMotion },
      { label: ENVIRONMENT_LABELS.viewport, value: viewport },
      { label: ENVIRONMENT_LABELS.screen, value: readScreenLabel() },
      { label: ENVIRONMENT_LABELS.pixelRatio, value: readDevicePixelRatio() },
      { label: ENVIRONMENT_LABELS.language, value: readLanguage() },
      { label: ENVIRONMENT_LABELS.timeZone, value: readTimeZone() },
      { label: ENVIRONMENT_LABELS.cpuCores, value: readCpuCores() },
      { label: ENVIRONMENT_LABELS.deviceMemory, value: readDeviceMemory() },
      { label: ENVIRONMENT_LABELS.touch, value: readTouchSupport() },
      { label: ENVIRONMENT_LABELS.storage, value: storage },
      { label: ENVIRONMENT_LABELS.rustEngine, value: rustEngineLabel },
      ...(rustEngineMonitorLabel === null
        ? []
        : [
            {
              label: ENVIRONMENT_LABELS.rustEngineMonitor,
              value: rustEngineMonitorLabel,
            },
          ]),
      ...Object.entries(buildInfo.packageVersions).map(([name, version]) => ({
        label: `Package: ${name}`,
        value: version,
      })),
      // Last, and always present: every field above it is a guess derived from
      // this string, so support needs it to check the guesses.
      { label: ENVIRONMENT_LABELS.userAgent, value: userAgent },
    ];
  }, [
    activeTheme,
    apiBaseUrl,
    apiVersion,
    buildInfo,
    buildNumber,
    osColorScheme,
    platformVersion,
    reducedMotion,
    rustEngineLabel,
    rustEngineMonitorLabel,
    storage,
    viewport,
    wsUrl,
  ]);
}
