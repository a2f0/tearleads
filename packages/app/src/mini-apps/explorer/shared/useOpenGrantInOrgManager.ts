import { useCallback } from "react";
import { useMiniAppBusActions } from "../../shared/bus/bus";
import type { MiniAppWindowPosition } from "../types";

export interface ExplorerGrantOrgManagerTarget {
  containerId: string;
  subjectId: string;
  subjectType: "group" | "user";
}

export function useOpenGrantInOrgManager() {
  const { openMiniApp } = useMiniAppBusActions();

  return useCallback(
    (
      grant: ExplorerGrantOrgManagerTarget,
      position?: MiniAppWindowPosition,
    ) => {
      openMiniApp({
        appId: "org-manager",
        message: {
          appId: "org-manager",
          containerId: grant.containerId,
          subjectId: grant.subjectId,
          subjectType: grant.subjectType,
          type: "open-grant",
        },
        // org-manager derives the grant route from this message, keeping
        // Explorer free of org-manager's route formatter.
        ...(position ? { position } : {}),
      });
    },
    [openMiniApp],
  );
}
