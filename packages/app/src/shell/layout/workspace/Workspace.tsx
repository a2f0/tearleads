import type {
  LauncherPlacement,
  LauncherRoutingMode,
  NavigationMode,
} from "@tearleads/windowing";
import { type ReactNode, useMemo, useState } from "react";
import type { AppHostConfig } from "../../../host/AppHostConfig";
import {
  DualPaneProvider,
  type PaneSide,
  PaneSideProvider,
  selfPaneLabel,
} from "../../pane/dual-pane";
import { PaneProvider } from "../../pane/runtime/PaneProvider";
import { Pane } from "../../pane/shell/Pane";
import { PeerSwitcher } from "./PeerSwitcher";
import {
  localIdentityNamespaceForWorkspace,
  type WORKSPACE_IDS,
} from "./WorkspaceProvider";

interface WorkspaceProps {
  hostConfig: AppHostConfig;
  active: boolean;
  navigationMode: NavigationMode;
  split: boolean;
  splitEligible: boolean;
  workspaceId: (typeof WORKSPACE_IDS)[number];
}

interface WorkspacePaneProps {
  active: boolean;
  activeLauncher?: boolean | undefined;
  label?: string | undefined;
  routedHidden?: boolean | undefined;
  routedLauncherPlacement?: LauncherPlacement | undefined;
  routedTaskbarStart?: ReactNode;
  routedVisible?: boolean | undefined;
  routing?: LauncherRoutingMode | undefined;
  side: PaneSide;
  split: boolean;
}

interface WorkspacePanesProps {
  active: boolean;
  hostConfig: AppHostConfig;
  navigationMode: NavigationMode;
  split: boolean;
  splitEligible: boolean;
}

function createWorkspaceHostConfig({
  hostConfig,
  workspaceId,
}: {
  hostConfig: AppHostConfig;
  workspaceId: (typeof WORKSPACE_IDS)[number];
}): AppHostConfig {
  return hostConfig.withOverrides({
    localIdentityNamespace: localIdentityNamespaceForWorkspace(
      hostConfig.localIdentityNamespace,
      workspaceId,
    ),
  });
}

function PaneSurface({
  active,
  activeLauncher,
  label,
  routedHidden,
  routedLauncherPlacement,
  routedTaskbarStart,
  routedVisible,
  routing,
  side,
  split,
}: WorkspacePaneProps) {
  const isLeft = side === "left";
  const className = `pane pane-${side}${active ? "" : " pane-hidden"}${!isLeft && !split ? " pane-unsplit" : ""}`;

  return (
    <Pane
      active={activeLauncher ?? (isLeft && active)}
      className={className}
      label={label}
      routedClassName={`pane-${side}`}
      routedHidden={routedHidden}
      routedLauncherPlacement={routedLauncherPlacement}
      routedTaskbarStart={routedTaskbarStart}
      routedVisible={routedVisible ?? (isLeft ? active : undefined)}
      routing={routing}
      windowedVisible={active && (isLeft || split)}
    />
  );
}

type DemoRoutedMode = "none" | "split" | "switcher";

function resolveDemoRoutedMode({
  isPeerDemo,
  routed,
  split,
  splitEligible,
}: {
  isPeerDemo: boolean;
  routed: boolean;
  split: boolean;
  splitEligible: boolean;
}): DemoRoutedMode {
  if (!isPeerDemo || !split || !routed) {
    return "none";
  }
  return splitEligible ? "split" : "switcher";
}

function buildIsolatedPaneProps({
  active,
  activePeerSide,
  demoRoutedMode,
  isPeerDemo,
  onSelectPeerSide,
  routed,
  side,
  split,
}: {
  active: boolean;
  activePeerSide: PaneSide;
  demoRoutedMode: DemoRoutedMode;
  isPeerDemo: boolean;
  onSelectPeerSide: (side: PaneSide) => void;
  routed: boolean;
  side: PaneSide;
  split: boolean;
}): Omit<WorkspacePaneProps, "side" | "split"> {
  const isLeft = side === "left";
  // Peer demo panes stay memory-routed in both modes: neither peer owns the
  // browser URL, and keeping `routing` stable preserves each peer's in-memory
  // navigation stack across windowed ↔ routed toggles.
  const routing: LauncherRoutingMode = isPeerDemo ? "memory" : "browser";
  const label =
    isPeerDemo && split && !routed ? selfPaneLabel(side) : undefined;

  switch (demoRoutedMode) {
    case "split":
      return {
        active,
        activeLauncher: active && isLeft,
        label,
        routedHidden: false,
        routedLauncherPlacement: "bottom",
        routedTaskbarStart: (
          <span className="routed-pane-peer-label">{selfPaneLabel(side)}</span>
        ),
        routedVisible: active,
        routing,
      };
    case "switcher":
      return {
        active,
        activeLauncher: active && activePeerSide === side,
        label,
        routedHidden: activePeerSide !== side,
        routedLauncherPlacement: undefined,
        routedTaskbarStart: (
          <PeerSwitcher
            activePeerSide={activePeerSide}
            onSelectPeerSide={onSelectPeerSide}
          />
        ),
        routedVisible: active,
        routing,
      };
    case "none":
      return {
        active,
        activeLauncher: active && isLeft,
        label,
        routedHidden: false,
        routedLauncherPlacement: undefined,
        routedTaskbarStart: undefined,
        routedVisible: active && isLeft,
        routing,
      };
  }
}

function IsolatedWorkspacePanes(props: WorkspacePanesProps) {
  const { active, hostConfig, navigationMode, split, splitEligible } = props;
  const [activePeerSide, setActivePeerSide] = useState<PaneSide>("left");
  const isPeerDemo = hostConfig.profile.features.panePeerUserIds;
  const routed = navigationMode === "routed";
  const demoRoutedMode = resolveDemoRoutedMode({
    isPeerDemo,
    routed,
    split,
    splitEligible,
  });

  return (
    <>
      {(["left", "right"] as const).map((side) => (
        <PaneSideProvider key={side} side={side}>
          <PaneProvider autoProvisionEnabled={active} hostConfig={hostConfig}>
            <PaneSurface
              {...buildIsolatedPaneProps({
                active,
                activePeerSide,
                demoRoutedMode,
                isPeerDemo,
                onSelectPeerSide: setActivePeerSide,
                routed,
                side,
                split,
              })}
              side={side}
              split={split}
            />
          </PaneProvider>
        </PaneSideProvider>
      ))}
    </>
  );
}

// The regular app is single-pane: it never splits, so there is only the left
// pane. In the shared policy every workspace is the *same* user looking at the
// same local data, so the runtime (identity + SQLite db) is mounted once above
// all workspaces by WorkspaceRuntimeHost (see Layout); each workspace here is
// just an alternate view that reuses it. That keeps both workspaces on one
// identity/db and means switching never tears the runtime down — it only flips
// which view is visible. Per-pane view state (open windows, route) lives in Pane.
function SharedWorkspaceView({ active }: { active: boolean }) {
  return (
    <PaneSideProvider side="left">
      <PaneSurface active={active} side="left" split={false} />
    </PaneSideProvider>
  );
}

export function Workspace(props: WorkspaceProps) {
  const {
    active,
    hostConfig,
    navigationMode,
    split,
    splitEligible,
    workspaceId,
  } = props;
  // The isolated (demo) policy keeps a runtime per workspace, so it still scopes
  // the namespace by workspace id. The shared policy reuses the hoisted runtime
  // and must NOT re-scope, or it would mint a second identity/db per workspace.
  const isolated = hostConfig.profile.paneRuntimePolicy === "isolated";
  const workspaceHostConfig = useMemo(() => {
    return isolated
      ? createWorkspaceHostConfig({ hostConfig, workspaceId })
      : hostConfig;
  }, [hostConfig, isolated, workspaceId]);

  return (
    <DualPaneProvider
      peerUserIdsEnabled={workspaceHostConfig.profile.features.panePeerUserIds}
    >
      {isolated ? (
        <IsolatedWorkspacePanes
          active={active}
          hostConfig={workspaceHostConfig}
          navigationMode={navigationMode}
          split={split}
          splitEligible={splitEligible}
        />
      ) : (
        <SharedWorkspaceView active={active} />
      )}
    </DualPaneProvider>
  );
}
