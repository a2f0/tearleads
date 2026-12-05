import type {
  DownloadQueueSummary,
  SyncLaneSummary,
} from "./syncActivityModel";
import type {
  BillingBlockScope,
  SyncUnavailableReason,
} from "./syncStatusModel";

const DETAIL_LABELS = {
  changesToUpload: "Changes to upload:",
  none: "none",
  blocked: ["change blocked", "changes blocked"],
  failed: ["change failed", "changes failed"],
  twoFactorRequired: "Two-factor authentication required to sync",
  recoveryItem: ["item in Recovery", "items in Recovery"],
  recoveryNotice: ["sync notice", "sync notices"],
  downloadsLoading: "Downloads: checking…",
  downloadsUnreadable: "Downloads: unable to check",
  downloadsNone: "Downloads: none waiting",
  item: ["item to download", "items to download"],
  downloadFailed: ["download failed", "downloads failed"],
  uploading: "Uploading",
  file: ["file", "files"],
  syncTaskRunning: ["sync task running", "sync tasks running"],
  syncPausedFor: "Sync paused for",
  organization: ["organization", "organizations"],
} as const;

// What the user can do when this device's data cannot be read at all; until
// then there is no queue to count in either direction.
const UNAVAILABLE_LABELS: Record<SyncUnavailableReason, string> = {
  "no-identity": "Create or restore an identity to start syncing.",
  locked: "Unlock this device to read and sync its data.",
};

function counted(
  count: number,
  [one, other]: readonly [string, string],
): string {
  return `${count} ${count === 1 ? one : other}`;
}

interface SyncStatusDetailsInput {
  /** Why nothing on this device can sync until the user acts, if so. */
  readonly unavailableReason: SyncUnavailableReason | null;
  readonly pendingWriteCount: number;
  readonly blockedWriteCount?: number | undefined;
  readonly failedWriteCount?: number | undefined;
  readonly twoFactorRequiredCount?: number | undefined;
  readonly recoveryItemCount?: number | undefined;
  readonly recoveryNoticeCount?: number | undefined;
  readonly downloads: DownloadQueueSummary;
  readonly lanes: SyncLaneSummary;
  /** Files imported into the Explorer that have not finished uploading. */
  readonly uploadingFileCount: number;
  /** Organizations whose sync is paused on this device. */
  readonly pausedOrganizationCount: number;
}

function describeDownloads(downloads: DownloadQueueSummary): string[] {
  switch (downloads.status) {
    case "loading":
      return [DETAIL_LABELS.downloadsLoading];
    case "unreadable":
      return [`${DETAIL_LABELS.downloadsUnreadable} — ${downloads.message}`];
    case "read": {
      if (downloads.pending === 0) return [DETAIL_LABELS.downloadsNone];
      const lines = [
        // Not "Downloading": offline or paused, nothing is.
        counted(downloads.pending, DETAIL_LABELS.item),
      ];
      if (downloads.failed > 0) {
        const failed = counted(downloads.failed, DETAIL_LABELS.downloadFailed);
        lines.push(
          downloads.firstError ? `${failed} — ${downloads.firstError}` : failed,
        );
      }
      return lines;
    }
  }
}

function describeFailedAndBlockedWrites(
  failedWriteCount: number,
  blockedWriteCount: number,
): string | null {
  const parts: string[] = [];
  if (failedWriteCount > 0) {
    parts.push(counted(failedWriteCount, DETAIL_LABELS.failed));
  }
  if (blockedWriteCount > 0) {
    parts.push(counted(blockedWriteCount, DETAIL_LABELS.blocked));
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function describeWriteAndRecoveryAttention(
  input: SyncStatusDetailsInput,
): ReadonlyArray<string> {
  const lines: string[] = [];
  const breakdown = describeFailedAndBlockedWrites(
    input.failedWriteCount ?? 0,
    input.blockedWriteCount ?? 0,
  );
  if (breakdown) lines.push(breakdown);
  if ((input.twoFactorRequiredCount ?? 0) > 0) {
    lines.push(DETAIL_LABELS.twoFactorRequired);
  }
  if ((input.recoveryItemCount ?? 0) > 0) {
    lines.push(
      counted(input.recoveryItemCount ?? 0, DETAIL_LABELS.recoveryItem),
    );
  }
  if ((input.recoveryNoticeCount ?? 0) > 0) {
    lines.push(
      counted(input.recoveryNoticeCount ?? 0, DETAIL_LABELS.recoveryNotice),
    );
  }
  return lines;
}

/**
 * The popover's lines below the status, covering outgoing writes (with
 * blocked/failed breakdown and 2FA holds), Recovery items & local sync
 * notices, downloads, active uploads, running sync tasks, and paused orgs.
 */
export function describeSyncStatusDetails(
  input: SyncStatusDetailsInput,
): ReadonlyArray<string> {
  if (input.unavailableReason !== null) {
    return [UNAVAILABLE_LABELS[input.unavailableReason]];
  }
  const lines = [
    `${DETAIL_LABELS.changesToUpload} ${
      input.pendingWriteCount === 0
        ? DETAIL_LABELS.none
        : String(input.pendingWriteCount)
    }`,
    ...describeWriteAndRecoveryAttention(input),
    ...describeDownloads(input.downloads),
  ];
  if (input.uploadingFileCount > 0) {
    lines.push(
      `${DETAIL_LABELS.uploading} ${counted(input.uploadingFileCount, DETAIL_LABELS.file)}`,
    );
  }
  if (input.lanes.running > 0) {
    lines.push(counted(input.lanes.running, DETAIL_LABELS.syncTaskRunning));
  }
  if (input.pausedOrganizationCount > 0) {
    lines.push(
      `${DETAIL_LABELS.syncPausedFor} ${counted(input.pausedOrganizationCount, DETAIL_LABELS.organization)}`,
    );
  }
  return lines;
}

/** What the popover can offer, in the order it lists them. */
export type SyncStatusActionId =
  | "sync-now"
  | "billing"
  | "two-factor"
  | "recovery"
  | "outgoing"
  | "downloads"
  | "sync-lanes";

interface SyncStatusActionsInput {
  /** Why nothing on this device can sync until the user acts, if so. */
  readonly unavailableReason: SyncUnavailableReason | null;
  /** Online, signed in, and the database open: a sync request can run. */
  readonly canSync: boolean;
  /** Whose billing paused sync, if any organization's did. */
  readonly billingBlock: BillingBlockScope | null;
  readonly pendingWriteCount: number;
  readonly twoFactorRequiredCount?: number | undefined;
  readonly recoveryTotalCount?: number | undefined;
  readonly queueReadFailed: boolean;
  readonly downloads: DownloadQueueSummary;
  readonly lanes: SyncLaneSummary;
  readonly uploadingFileCount: number;
}

/**
 * The popover's actions: Sync now, Update billing, Enable 2FA (when blocked by
 * organization 2FA policy), Open Recovery (when orphans/retained folders/local
 * notices exist), Open Outgoing (deduplicating write queue and uploads), View
 * downloads, and View sync lanes. None while this device's data cannot be read.
 */
export function listSyncStatusActions(
  input: SyncStatusActionsInput,
): ReadonlyArray<SyncStatusActionId> {
  // No view can show a queue this device cannot read.
  if (input.unavailableReason !== null) return [];
  const actions: SyncStatusActionId[] = [];
  if (input.canSync && input.billingBlock !== "active")
    actions.push("sync-now");
  if (input.billingBlock !== null) actions.push("billing");
  if ((input.twoFactorRequiredCount ?? 0) > 0) actions.push("two-factor");
  if ((input.recoveryTotalCount ?? 0) > 0) actions.push("recovery");
  if (
    input.pendingWriteCount > 0 ||
    input.queueReadFailed ||
    input.uploadingFileCount > 0
  )
    actions.push("outgoing");
  if (
    input.downloads.status === "unreadable" ||
    (input.downloads.status === "read" && input.downloads.pending > 0)
  )
    actions.push("downloads");
  if (input.lanes.running > 0 || input.lanes.failed > 0)
    actions.push("sync-lanes");
  return actions;
}
