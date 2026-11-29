import { type MenuPosition, useWindowActions } from "@tearleads/windowing";
import { useCallback } from "react";
import { LocalKeyringUnlockWindow } from "../../../mini-apps/shared/gates/LocalKeyringUnlockGate";
import { launchSystemMonitorWindow } from "../../../mini-apps/system-monitor/launchSystemMonitorWindow";
import { useSystemMonitor } from "../../../mini-apps/system-monitor/SystemMonitorProvider";
import type { MiniAppId } from "../../../mini-apps/types";
import { useAppNavigationActions } from "../../../navigation/AppNavigationProvider";

interface PaneWindowMenuActionOptions {
  position: MenuPosition;
  onClose: () => void;
}

export function usePaneWindowMenuActions({
  position,
  onClose,
}: PaneWindowMenuActionOptions) {
  const { create } = useWindowActions();
  const { openMiniApp: openMiniAppRoute } = useAppNavigationActions();
  const { isPinned, unpinToWindow } = useSystemMonitor();

  const openUnlockWindow = useCallback(() => {
    create(
      "Unlock Database",
      position.x,
      position.y,
      LocalKeyringUnlockWindow,
      { initialShowSidebar: false },
    );
    onClose();
  }, [create, onClose, position]);

  const openMiniApp = useCallback(
    (appId: MiniAppId) => {
      const isMonitor = appId === "system-monitor";
      const openWindow = () =>
        openMiniAppRoute({
          appId,
          position,
          reuseExisting: isMonitor,
        });
      if (isMonitor) {
        launchSystemMonitorWindow({
          isPinned,
          openWindow,
          unpinToWindow,
        });
      } else {
        openWindow();
      }
      onClose();
    },
    [isPinned, onClose, openMiniAppRoute, position, unpinToWindow],
  );

  return { openMiniApp, openUnlockWindow };
}
