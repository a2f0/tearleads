import { useCallback, useEffect } from "react";
import { isExplorerOrphanedDocumentsId } from "../../../stores/explorer/orphanedDocuments";
import { useMiniAppBusActions } from "../../shared/bus/bus";
import {
  getActiveExplorerContainerId,
  setActiveExplorerContainerId,
} from "../../shared/containers/activeExplorerContainer";

/**
 * Publish Explorer's active container id so Search can offer "Current folder"
 * even when launched from the Start menu or taskbar, and expose a hand-off
 * callback that opens Search scoped to a specific folder.
 */
export function useExplorerSearchBridge(activeContainerId: string | null) {
  const { openMiniApp } = useMiniAppBusActions();

  useEffect(() => {
    const publishedId =
      activeContainerId && !isExplorerOrphanedDocumentsId(activeContainerId)
        ? activeContainerId
        : null;
    setActiveExplorerContainerId(publishedId);
    return () => {
      if (getActiveExplorerContainerId() === publishedId) {
        setActiveExplorerContainerId(null);
      }
    };
  }, [activeContainerId]);

  return useCallback(
    (containerId: string) => {
      openMiniApp({
        appId: "search",
        message: {
          appId: "search",
          scope: {
            containerId,
            includeSubfolders: true,
            kind: "folder",
          },
          type: "set-scope",
        },
        pathSegments: ["containers", containerId],
      });
    },
    [openMiniApp],
  );
}
