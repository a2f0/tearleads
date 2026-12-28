import { useCallback } from "react";
import { useMiniAppMessage } from "../../shared/bus/bus";
import type { OrgManagerGrantRouteRef } from "../routes";

export function useOrgManagerRouteMessages(
  selectGroup: (groupId: string) => void,
  openGrantRoute: (grantRef: OrgManagerGrantRouteRef) => void,
) {
  useMiniAppMessage(
    "org-manager",
    useCallback(
      (message) => {
        if (message.type === "open-group") {
          selectGroup(message.groupId);
          return;
        }

        if (message.type === "open-grant") {
          openGrantRoute({
            containerId: message.containerId,
            subjectId: message.subjectId,
            subjectType: message.subjectType,
          });
        }
      },
      [openGrantRoute, selectGroup],
    ),
  );
}
