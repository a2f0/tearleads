import { useMemo } from "react";
import { EXPLORER_ORPHANED_DOCUMENTS_ID } from "../../stores/explorer/orphanedDocuments";
import {
  SyncStatusPopover,
  type SyncStatusPopoverAction,
} from "./SyncStatusPopover";
import type { DownloadQueueSummary } from "./syncActivityModel";
import {
  describeSyncStatusDetails,
  describeSyncStatusPopoverTitle,
  listSyncStatusActions,
  type SyncStatusActionId,
} from "./syncStatusPopoverModel";
import type { SyncStatusResult } from "./useSyncStatus";

const SYNC_STATUS_ACTION_LABELS: Record<SyncStatusActionId, string> = {
  "sync-now": "Sync now",
  // Jumps to the Org Manager's Billing view — where the "Update billing to
  // resume" instruction in the billing-paused status text can actually be
  // done. That view bills the *active* org; when the block is another
  // organization's, its org switcher is how the lapsed org is reached.
  billing: "Update billing",
  "two-factor": "Enable 2FA",
  recovery: "Open Recovery",
  outgoing: "Open Outgoing",
  downloads: "View downloads",
  "sync-lanes": "View sync lanes",
};

/** A view the popover opens, by app id, since a tray app imports no mini-app. */
export interface SyncStatusViewRequest {
  readonly appId: "explorer" | "identity-manager" | "org-manager";
  readonly pathSegments: ReadonlyArray<string>;
}

type SyncStatusViewActionId = Exclude<SyncStatusActionId, "sync-now">;

// Each path is the one the destination itself writes for that view. Uploads
// and the write queue share Explorer's Outgoing table; Recovery routes to the
// virtual orphaned-documents collection; 2FA routes to Identity Manager.
const VIEW_DESTINATIONS: Record<SyncStatusViewActionId, SyncStatusViewRequest> =
  {
    billing: { appId: "org-manager", pathSegments: ["billing"] },
    downloads: { appId: "explorer", pathSegments: ["incoming"] },
    outgoing: { appId: "explorer", pathSegments: ["outgoing"] },
    recovery: {
      appId: "explorer",
      pathSegments: ["containers", EXPLORER_ORPHANED_DOCUMENTS_ID],
    },
    "sync-lanes": { appId: "explorer", pathSegments: ["sync"] },
    "two-factor": { appId: "identity-manager", pathSegments: ["two-factor"] },
  };

/**
 * The open popover without the SDK or navigation: the status, what waits in
 * each direction, and the actions that apply, each closing the popover once
 * it runs.
 */
export function SyncStatusPopoverBody({
  canSync,
  downloads,
  onClose,
  onOpenView,
  onSyncNow,
  online,
  sync,
  uploadingFileCount,
}: {
  /** Online, signed in, and the database open: a sync request can run. */
  canSync: boolean;
  downloads: DownloadQueueSummary;
  onClose: () => void;
  onOpenView: (request: SyncStatusViewRequest) => void;
  onSyncNow: () => void;
  /** Whether the runtime currently reports network connectivity. */
  online: boolean;
  sync: SyncStatusResult;
  uploadingFileCount: number;
}) {
  const recoveryTotalCount =
    (sync.recoveryItemCount ?? 0) + (sync.recoveryNoticeCount ?? 0);
  const actions = useMemo(
    () =>
      listSyncStatusActions({
        billingBlock: sync.billingBlock,
        canSync,
        recoveryTotalCount,
        twoFactorRequiredCount: sync.twoFactorRequiredCount,
        unavailableReason: sync.unavailableReason,
      }).map(
        (id): SyncStatusPopoverAction => ({
          id,
          label:
            id === "sync-now" && sync.status === "reconnecting"
              ? "Retry now"
              : SYNC_STATUS_ACTION_LABELS[id],
          onSelect: () => {
            if (id === "sync-now") onSyncNow();
            else onOpenView(VIEW_DESTINATIONS[id]);
            onClose();
          },
        }),
      ),
    [
      canSync,
      onClose,
      onOpenView,
      onSyncNow,
      recoveryTotalCount,
      sync.billingBlock,
      sync.status,
      sync.twoFactorRequiredCount,
      sync.unavailableReason,
    ],
  );
  const title = describeSyncStatusPopoverTitle({
    canSync,
    downloads,
    lanes: sync.lanes,
    online,
    pausedOrganizationCount: sync.pausedOrganizationCount,
    status: sync.status,
    title: sync.title,
    unavailableReason: sync.unavailableReason,
    uploadingFileCount,
  });
  const details = describeSyncStatusDetails({
    blockedWriteCount: sync.blockedWriteCount,
    downloads,
    failedWriteCount: sync.failedWriteCount,
    heldPlaceCount: sync.heldPlaceCount,
    lanes: sync.lanes,
    pausedOrganizationCount: sync.pausedOrganizationCount,
    pendingWriteCount: sync.pendingWriteCount,
    reconnecting: sync.reconnecting,
    recoveryItemCount: sync.recoveryItemCount,
    recoveryNoticeCount: sync.recoveryNoticeCount,
    twoFactorRequiredCount: sync.twoFactorRequiredCount,
    unavailableReason: sync.unavailableReason,
    uploadingFileCount,
  });
  return (
    <SyncStatusPopover actions={actions} details={details} title={title} />
  );
}
