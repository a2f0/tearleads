import { TearleadsFrame } from "@tearleads/ui";
import {
  KeyboardShortcutsProvider,
  NavigationModeOverrideProvider,
  StartMenuPreferencesProvider,
  SystemTrayProvider,
  useNavigationMode,
  useNavigationModeDocumentAttribute,
  useNavigationModeOverride,
} from "@tearleads/windowing";
import { type PropsWithChildren, useMemo } from "react";
import { APP_KEYBOARD_SHORTCUTS } from "../../components/mini-app/keyboard/appKeyboardShortcuts";
import type { AppHostConfig } from "../../host/AppHostConfig";
import { MINI_APP_LAUNCHER } from "../../mini-apps/registry";
import { MiniAppLauncherProvider } from "../../mini-apps/shared/launcher/miniAppLauncher";
import { StartScreenProvider } from "../../navigation/StartScreenProvider";
import { AppRuntimeProvider } from "../../providers/AppRuntimeProvider";
import { DeveloperModeProvider } from "../../providers/developer-mode/DeveloperModeProvider";
import {
  AppFeatureFlagsProvider,
  useAppFeatureFlags,
} from "../../providers/feature-flags/AppFeatureFlagsProvider";
import { IconPackProvider } from "../../theme/IconPackProvider";
import { ThemeProvider } from "../../theme/ThemeProvider";
import { WallpaperProvider } from "../../theme/WallpaperProvider";
import { TRAY_APPS } from "../../tray-apps/registry";
import { AppScreensaverHost } from "./AppScreensaverHost";
import { BillingBanner } from "./BillingBanner";
import { DemoLegalTermsGate } from "./DemoLegalTermsGate";
import { RuntimeRestartNotice } from "./RuntimeRestartNotice";
import "./Layout.css";
import "./AppChrome.css";
import { useTableDividerLinesDocumentAttribute } from "./useTableDividerLinesDocumentAttribute";
import { Workspace } from "./workspace/Workspace";
import {
  SINGLE_WORKSPACE_IDS,
  useWorkspace,
  WORKSPACE_IDS,
  WorkspaceProvider,
} from "./workspace/WorkspaceProvider";

interface LayoutProps {
  hostConfig: AppHostConfig;
}

// The single app-wide identity namespace for the shared runtime policy. Every
// workspace and pane reuses the one hoisted runtime, so its persisted identity
// (and SQLite db) live under one stable namespace rather than a per-pane one.
const SHARED_RUNTIME_LOCAL_IDENTITY_NAMESPACE = "tearleads.app";

// Where the lower-right windowed/routed switch persists the user's choice.
const NAVIGATION_MODE_STORAGE_KEY = "tearleads.navigation.mode";

// Where the tray apps the user turned off persist. Like the theme, which tray
// apps show is a display preference, so every pane's tray shares it.
const TRAY_DISABLED_APPS_STORAGE_KEY = "tearleads.tray.disabled";

// The shared policy mounts ONE runtime (identity + SQLite db) above every
// workspace, so all workspaces are the same user on the same local database and
// switching never tears the db down. The isolated (demo) policy keeps a runtime
// per workspace (see Workspace), so it passes the workspaces through unwrapped.
function WorkspaceRuntimeHost({
  children,
  hostConfig,
}: PropsWithChildren<{ hostConfig: AppHostConfig }>) {
  // The isolated policy scopes the namespace per pane via PaneProvider, and the
  // shared runtime here must do the equivalent or local identity persistence is
  // disabled: useLocalIdentityPersistence returns null for an undefined
  // namespace, so the identity (and database) would be regenerated on every
  // reload instead of restored. Only fall back to the stable app-wide namespace
  // for the shared policy when the host left it unset; honor
  // disableLocalIdentityPersistence by leaving it unset, exactly as PaneProvider
  // does. The isolated policy never reads this (it returns children below), so
  // skip the override work for it too.
  const sharedHostConfig = useMemo(() => {
    if (
      hostConfig.profile.paneRuntimePolicy === "isolated" ||
      hostConfig.disableLocalIdentityPersistence ||
      hostConfig.localIdentityNamespace != null
    ) {
      return hostConfig;
    }
    return hostConfig.withOverrides({
      localIdentityNamespace: SHARED_RUNTIME_LOCAL_IDENTITY_NAMESPACE,
    });
  }, [hostConfig]);

  // The demo's panes register on their own, so one agreement precedes both.
  if (hostConfig.profile.paneRuntimePolicy === "isolated") {
    return <DemoLegalTermsGate>{children}</DemoLegalTermsGate>;
  }

  return (
    <AppRuntimeProvider hostConfig={sharedHostConfig}>
      <AppScreensaverHost>
        <MiniAppLauncherProvider>
          <BillingBanner />
          {children}
        </MiniAppLauncherProvider>
      </AppScreensaverHost>
    </AppRuntimeProvider>
  );
}

function LayoutInner({ hostConfig }: LayoutProps) {
  // The override is driven by the footer/taskbar mode switch. It defaults to
  // null (host/default mode) until the user flips that lower-right control.
  const { override } = useNavigationModeOverride();
  const navigationMode = useNavigationMode({
    forcedMode: hostConfig.navigationMode,
    override,
    preferredMode: hostConfig.profile.preferredNavigationMode,
  });
  const split = hostConfig.profile.defaultSplit;
  const { activeWorkspace, workspaceIds } = useWorkspace();

  // Only peer profiles (the demo) use their configured split: the second pane
  // is the peer. The regular app is single-pane.
  const peerPanes = hostConfig.profile.features.panePeerUserIds;
  const routed = navigationMode === "routed";
  const demoPeerSplit = peerPanes && split && !routed;

  // Expose the active layout on <html> so CSS can size interactive controls for
  // touch whenever the routed (mobile/tablet/iPad) shell is active.
  useNavigationModeDocumentAttribute(navigationMode);

  // One tree for both modes. The windowed↔routed switch only changes the frame
  // chrome and each pane's leaf surface — never the runtime-owning PaneProvider
  // subtrees — so React keeps those mounted and the SQLite worker / SDK client /
  // websocket / keyring session survive the toggle instead of rebooting.
  return (
    <TearleadsFrame
      className={
        routed
          ? "layout layout--routed"
          : demoPeerSplit
            ? "layout layout--split layout--demo-peer-split"
            : split
              ? "layout layout--split"
              : "layout"
      }
      showHeader={false}
    >
      {/* One realm runs every pane's documents, so one notice serves both
          runtime policies. */}
      <RuntimeRestartNotice />
      <WorkspaceRuntimeHost hostConfig={hostConfig}>
        {workspaceIds.map((id) => (
          <Workspace
            key={id}
            hostConfig={hostConfig}
            active={activeWorkspace === id}
            navigationMode={navigationMode}
            split={split}
            workspaceId={id}
          />
        ))}
      </WorkspaceRuntimeHost>
    </TearleadsFrame>
  );
}

function FeatureFlaggedWorkspaceLayout({ hostConfig }: LayoutProps) {
  const { isEnabled } = useAppFeatureFlags();
  useTableDividerLinesDocumentAttribute(isEnabled("hide-table-divider-lines"));
  const workspaceIds =
    hostConfig.profile.features.panePeerUserIds ||
    !isEnabled("workspace-switcher")
      ? SINGLE_WORKSPACE_IDS
      : WORKSPACE_IDS;

  return (
    <WorkspaceProvider workspaceIds={workspaceIds}>
      <LayoutInner hostConfig={hostConfig} />
    </WorkspaceProvider>
  );
}

export function Layout({ hostConfig }: LayoutProps) {
  return (
    <ThemeProvider themes={hostConfig.profile.themes}>
      <IconPackProvider>
        <WallpaperProvider>
          <StartScreenProvider>
            <StartMenuPreferencesProvider
              definition={MINI_APP_LAUNCHER}
              storageKey="tearleads.startMenu.visibility"
            >
              <SystemTrayProvider
                definition={TRAY_APPS}
                storageKey={TRAY_DISABLED_APPS_STORAGE_KEY}
              >
                <KeyboardShortcutsProvider definition={APP_KEYBOARD_SHORTCUTS}>
                  <NavigationModeOverrideProvider
                    storageKey={NAVIGATION_MODE_STORAGE_KEY}
                  >
                    <DeveloperModeProvider>
                      <AppFeatureFlagsProvider>
                        <FeatureFlaggedWorkspaceLayout
                          hostConfig={hostConfig}
                        />
                      </AppFeatureFlagsProvider>
                    </DeveloperModeProvider>
                  </NavigationModeOverrideProvider>
                </KeyboardShortcutsProvider>
              </SystemTrayProvider>
            </StartMenuPreferencesProvider>
          </StartScreenProvider>
        </WallpaperProvider>
      </IconPackProvider>
    </ThemeProvider>
  );
}
