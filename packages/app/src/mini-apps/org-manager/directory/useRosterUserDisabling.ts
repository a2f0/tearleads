import { useCallback, useState } from "react";
import type { OrgManagerModel } from "../model/useOrgManagerModel";

export interface RosterUserDisabling {
  /** The user asked to leave, so the admin chose to approve that request. */
  readonly approvesLeaveRequest: boolean;
}

/**
 * Tracks the disable that is running, so its dialog can cover the window until
 * it settles. Leaving the organization or the sign-in it started in drops it.
 */
export function useRosterUserDisabling(
  model: Pick<
    OrgManagerModel,
    | "captureOperationScope"
    | "contextMenuRosterUserAskedToLeave"
    | "disableRosterUser"
    | "isOperationScopeActive"
  >,
) {
  const {
    captureOperationScope,
    contextMenuRosterUserAskedToLeave,
    disableRosterUser: runDisable,
    isOperationScopeActive,
  } = model;
  const [running, setRunning] = useState<{
    disabling: RosterUserDisabling;
    scope: NonNullable<ReturnType<OrgManagerModel["captureOperationScope"]>>;
  } | null>(null);

  const disableRosterUser = useCallback(
    (userId: string) => {
      const scope = captureOperationScope();
      if (!scope) {
        return;
      }

      const started = {
        disabling: { approvesLeaveRequest: contextMenuRosterUserAskedToLeave },
        scope,
      };
      setRunning(started);
      void runDisable(userId).finally(() => {
        setRunning((current) => (current === started ? null : current));
      });
    },
    [captureOperationScope, contextMenuRosterUserAskedToLeave, runDisable],
  );

  return {
    disableRosterUser,
    disabling:
      running && isOperationScopeActive(running.scope)
        ? running.disabling
        : null,
  };
}
