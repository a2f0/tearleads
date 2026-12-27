import { TearleadsFrame } from "@tearleads/ui";
import { useWindowingApp, WindowingAppProvider } from "@tearleads/windowing";
import { type PropsWithChildren, useEffect, useMemo, useRef } from "react";
import { classNames } from "../../components/shared/classNames";
import type { AppHostConfig } from "../../host/AppHostConfig";
import { MiniAppLauncherProvider } from "../../mini-apps/shared/launcher/miniAppLauncher";
import { StartScreenProvider } from "../../navigation/StartScreenProvider";
import { AppRuntimeProvider } from "../../providers/AppRuntimeProvider";
import { DeveloperModeProvider } from "../../providers/developer-mode/DeveloperModeProvider";
import {
  AppFeatureFlagsProvider,
  useAppFeatureFlags,
} from "../../providers/feature-flags/AppFeatureFlagsProvider";
import { IconPackProvider } from "../../theme/IconPackProvider";
import { AppScreensaverHost } from "./AppScreensaverHost";
import { createAppWindowingConfig } from "./appWindowingConfig";
import { BillingBanner } from "./BillingBanner";
import { DemoLegalTermsGate } from "./DemoLegalTermsGate";
import "./Layout.css";
import "./AppChrome.css";
import { useTableDividerLinesDocumentAttribute } from "./useTableDividerLinesDocumentAttribute";
import { useDemoSplitEligible } from "./workspace/useDemoSplitEligible";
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

const ACTIVE_CONTENT_PANE_SELECTOR =
  ".routed-pane:not([hidden]) .routed-pane-main, .pane:not(.pane-hidden):not(.pane-unsplit) .pane-main, .demo-legal-terms-gate";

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
  // The user's choice from the footer/taskbar mode switch, else the host's
  // layout (see createAppWindowingConfig).
  const { mode: navigationMode } = useWindowingApp();
  const split = hostConfig.profile.defaultSplit;
  const { activeWorkspace, workspaceIds } = useWorkspace();
  // Only peer profiles (the demo) use their configured split: the second pane
  // is the peer. In routed mode the split shows side by side at >= 1024px and
  // collapses to a single pane with a peer switcher on narrower screens.
  const peerPanes = hostConfig.profile.features.panePeerUserIds;
  const demoSplitEligible = useDemoSplitEligible(peerPanes && split);
  const routed = navigationMode === "routed";
  const demoPeerSplit = peerPanes && split && (!routed || demoSplitEligible);
  const splitActive = split && (!routed || demoPeerSplit);
  const skipLinkRef = useRef<HTMLAnchorElement>(null);

  useEffect(() => {
    const link = skipLinkRef.current;
    if (!link) return;
    const handleSkipToContent = (event: MouseEvent) => {
      event.preventDefault();
      const target =
        link
          .closest(".tearleads-frame.layout")
          ?.querySelector(ACTIVE_CONTENT_PANE_SELECTOR) ??
        document.querySelector(ACTIVE_CONTENT_PANE_SELECTOR);
      if (target instanceof HTMLElement) {
        target.focus();
      }
    };
    link.addEventListener("click", handleSkipToContent);
    return () => link.removeEventListener("click", handleSkipToContent);
  }, []);

  // One tree for both modes. The windowed↔routed switch only changes the frame
  // chrome and each pane's leaf surface — never the runtime-owning PaneProvider
  // subtrees — so React keeps those mounted and the SQLite worker / SDK client /
  // websocket / keyring session survive the toggle instead of rebooting.
  return (
    <TearleadsFrame
      className={classNames(
        "layout",
        routed && "layout--routed",
        splitActive && "layout--split",
        demoPeerSplit && "layout--demo-peer-split",
      )}
      showHeader={false}
    >
      <a className="app-skip-link" href="#main-content" ref={skipLinkRef}>
        Skip to content
      </a>
      <h1 className="app-sr-only">Tearleads</h1>
      <WorkspaceRuntimeHost hostConfig={hostConfig}>
        {workspaceIds.map((id) => (
          <Workspace
            key={id}
            hostConfig={hostConfig}
            active={activeWorkspace === id}
            navigationMode={navigationMode}
            split={split}
            splitEligible={demoSplitEligible}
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

// WindowingAppProvider mounts the display preferences every pane shares (theme,
// wallpaper, start menu, tray, keyboard shortcuts) and the layout, which it
// stamps on <html> so CSS sizes controls for touch in the routed shell.
export function Layout({ hostConfig }: LayoutProps) {
  const windowingConfig = useMemo(
    () => createAppWindowingConfig(hostConfig),
    [hostConfig],
  );
  return (
    <WindowingAppProvider config={windowingConfig}>
      <IconPackProvider>
        <StartScreenProvider>
          <DeveloperModeProvider>
            <AppFeatureFlagsProvider>
              <FeatureFlaggedWorkspaceLayout hostConfig={hostConfig} />
            </AppFeatureFlagsProvider>
          </DeveloperModeProvider>
        </StartScreenProvider>
      </IconPackProvider>
    </WindowingAppProvider>
  );
}
