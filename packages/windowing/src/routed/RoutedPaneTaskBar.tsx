import type { ReactNode, RefObject } from "react";
import type { RoutedLayoutTier } from "../launcher/useRoutedLayoutTier";
import { StartMenuButton } from "../menu/StartMenuButton";
import type { LauncherPlacement } from "./launcherPlacement";

interface RoutedPaneTaskBarProps {
  drawerOpen: boolean;
  hidden: boolean;
  launcherPlacement: LauncherPlacement;
  menuButtonRef: RefObject<HTMLButtonElement | null>;
  menuIcon: ReactNode;
  navPanelId: string;
  onOpenStartMenuSettings?: (() => void) | undefined;
  onToggleDrawer: () => void;
  onToggleRail: () => void;
  railExpanded: boolean;
  sheetId: string;
  start?: ReactNode;
  tier: RoutedLayoutTier;
  tray: ReactNode;
}

/**
 * The routed shell's bottom taskbar — the routed counterpart of a desktop's
 * taskbar. Present in both tiers: the centered menu icon opens the launcher
 * sheet on mobile or in bottom mode, and reveals the rail in tablet side mode.
 * The leading slot holds optional host controls (such as a pane label or peer
 * switcher), and the trailing corner hosts the tray. On mobile it hides while
 * a text-editing control has focus to leave room for the software keyboard.
 */
export function RoutedPaneTaskBar({
  drawerOpen,
  hidden,
  launcherPlacement,
  menuButtonRef,
  menuIcon,
  navPanelId,
  onOpenStartMenuSettings,
  onToggleDrawer,
  onToggleRail,
  railExpanded,
  sheetId,
  start,
  tier,
  tray,
}: RoutedPaneTaskBarProps) {
  const usesSheet = tier === "mobile" || launcherPlacement === "bottom";
  const expanded = usesSheet ? drawerOpen : railExpanded;
  // The launcher sheet stays mounted (just hidden), so keep its disclosure
  // relationship wired regardless of open state. The tablet rail's
  // nav panel only exists while expanded, so reference it only then (mirroring
  // the rail toggle) rather than pointing aria-controls at an absent element.
  const controls = usesSheet ? sheetId : expanded ? navPanelId : undefined;

  return (
    <footer className="routed-pane-taskbar" hidden={hidden}>
      {start != null && (
        <div className="routed-pane-taskbar-start">{start}</div>
      )}
      <StartMenuButton
        onOpenSettings={onOpenStartMenuSettings}
        aria-controls={controls}
        aria-expanded={expanded}
        aria-label="Menu"
        className="routed-pane-taskbar-menu-button"
        ref={menuButtonRef}
        onClick={usesSheet ? onToggleDrawer : onToggleRail}
      >
        {menuIcon}
      </StartMenuButton>
      <div className="routed-pane-taskbar-end">{tray}</div>
    </footer>
  );
}
