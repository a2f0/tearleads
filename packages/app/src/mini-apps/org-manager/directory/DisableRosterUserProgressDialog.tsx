import { MiniAppBusyDialog } from "../../../components/mini-app/MiniAppLayout";
import { ORG_MANAGER_BUSY_LABELS } from "../grants/busyLabels";
import type { RosterUserDisabling } from "./useRosterUserDisabling";

/** Covers the window while a user is disabled, which cannot be cancelled. */
export function DisableRosterUserProgressDialog({
  disabling,
}: {
  disabling: RosterUserDisabling | null;
}) {
  return disabling ? (
    <MiniAppBusyDialog
      description={ORG_MANAGER_BUSY_LABELS.disablingUserDescription}
      label={
        disabling.approvesLeaveRequest
          ? ORG_MANAGER_BUSY_LABELS.approvingLeaveRequest
          : ORG_MANAGER_BUSY_LABELS.disablingUser
      }
    />
  ) : null;
}
