import { useRef } from "react";
import {
  MiniAppModalBackdrop,
  MiniAppModalBusyOverlay,
  MiniAppModalPanel,
  useModalEscapeAndFocusRestore,
} from "../../../components/mini-app/MiniAppLayout";
import { ORG_MANAGER_BUSY_LABELS } from "../grants/busyLabels";
import type { RosterUserDisabling } from "./useRosterUserDisabling";

const ignoreEscape = () => undefined;

function DisableRosterUserProgressDialogOpen({
  approvesLeaveRequest,
}: RosterUserDisabling) {
  const panelRef = useRef<HTMLDivElement>(null);
  useModalEscapeAndFocusRestore(ignoreEscape, panelRef, {
    escapeDisabled: true,
  });
  const label = approvesLeaveRequest
    ? ORG_MANAGER_BUSY_LABELS.approvingLeaveRequest
    : ORG_MANAGER_BUSY_LABELS.disablingUser;

  return (
    <MiniAppModalBackdrop layer="raised" role="presentation">
      <MiniAppModalPanel
        ref={panelRef}
        aria-label={label}
        aria-modal="true"
        role="dialog"
      >
        <MiniAppModalBusyOverlay
          description={ORG_MANAGER_BUSY_LABELS.disablingUserDescription}
          label={label}
        />
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

/** Covers the window while a user is disabled, which cannot be cancelled. */
export function DisableRosterUserProgressDialog({
  disabling,
}: {
  disabling: RosterUserDisabling | null;
}) {
  return disabling ? (
    <DisableRosterUserProgressDialogOpen {...disabling} />
  ) : null;
}
