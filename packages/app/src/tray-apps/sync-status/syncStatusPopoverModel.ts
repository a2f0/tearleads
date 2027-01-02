import type {
  DownloadQueueSummary,
  SyncLaneSummary,
} from "./syncActivityModel";
import {
  type BillingBlockScope,
  describeSyncHold,
  SYNC_STATUS_OFFLINE_SYNCED_LABEL,
  type SyncStatus,
  type SyncUnavailableReason,
} from "./syncStatusModel";

const DETAIL_LABELS = {
  changesToUpload: "Changes to upload:",
  none: "none",
  blocked: ["change blocked", "changes blocked"],
  failed: ["change failed", "changes failed"],
  heldPlace: [
    "change waiting to confirm folder location",
    "changes waiting to confirm folder location",
  ],
  twoFactorRequired: "Two-factor authentication required to sync",
  recoveryItem: ["item in Recovery", "items in Recovery"],
  recoveryNotice: ["sync notice", "sync notices"],
  downloads: "Downloads:",
  downloadsLoading: "Downloads: checking…",
  downloadsUnreadable: "Downloads: unable to check",
  downloadsNone: "Downloads: none waiting",
  downloadsWaitingSuffix: "waiting",
  downloadFailed: ["download failed", "downloads failed"],
  uploading: "Uploading",
  file: ["file", "files"],
  syncTasks: "Sync tasks:",
  syncTasksIdle: "Sync tasks: idle",
  syncTasksRetrying: "Sync tasks: retrying",
  syncTasksRunningSuffix: "running",
  syncPausedFor: "Sync paused for",
  organization: ["organization", "organizations"],
} as const;

const POPOVER_TITLE_LABELS = {
  downloadingUpdates: "Downloading updates…",
  downloadsWaiting: "Downloads waiting",
  syncingUpdates: "Syncing updates…",
  unableToCheckDownloads: "Unable to check downloads",
  uploadingFiles: "Uploading files…",
  uploadsWaiting: "Uploads waiting",
} as const;

// What the user can do when this device's data cannot be read at all; until
// then there is no queue to count in either direction.
const UNAVAILABLE_LABELS: Record<SyncUnavailableReason, string> = {
  "no-identity": "Create or restore an identity to start syncing.",
  locked: "Unlock this device to read and sync its data.",
  "other-version": "Close the other Tearleads tabs, or reload them all.",
  stopped: "Reload this page to read and sync its data.",
};

function counted(
  count: number,
  [one, other]: readonly [string, string],
): string {
  return `${count} ${count === 1 ? one : other}`;
}

interface SyncStatusPopoverTitleInput {
  readonly status: SyncStatus;
  readonly title: string;
  readonly unavailableReason: SyncUnavailableReason | null;
  readonly online: boolean;
  readonly canSync: boolean;
  readonly pausedOrganizationCount: number;
  readonly downloads: DownloadQueueSummary;
  readonly lanes: SyncLaneSummary;
  readonly uploadingFileCount: number;
}

function describePendingDownloadsTitle(
  input: SyncStatusPopoverTitleInput,
  downloads: Extract<DownloadQueueSummary, { readonly status: "read" }>,
  holdSuffix: string,
): string {
  if (downloads.failed > 0 && input.lanes.running === 0) {
    return `${counted(downloads.failed, DETAIL_LABELS.downloadFailed)}${holdSuffix}`;
  }
  // Newly discovered stubs land in SQLite briefly before the next pull lane
  // starts; while online with no paused orgs, read as actively downloading
  // rather than flickering between "Downloads waiting" and "Downloading updates…".
  const activelyDownloading =
    input.online &&
    input.canSync &&
    (input.lanes.running > 0 ||
      input.status === "syncing" ||
      input.pausedOrganizationCount === 0);
  if (activelyDownloading) {
    const pauseSuffix = describeSyncHold({
      online: true,
      syncPaused: input.pausedOrganizationCount > 0,
    });
    return `${POPOVER_TITLE_LABELS.downloadingUpdates}${pauseSuffix}`;
  }
  return `${POPOVER_TITLE_LABELS.downloadsWaiting}${holdSuffix}`;
}

function describeUploadsTitle(
  input: SyncStatusPopoverTitleInput,
  holdSuffix: string,
): string {
  if (input.online && input.canSync) {
    const pauseSuffix = describeSyncHold({
      online: true,
      syncPaused: input.pausedOrganizationCount > 0,
    });
    return `${POPOVER_TITLE_LABELS.uploadingFiles}${pauseSuffix}`;
  }
  return `${POPOVER_TITLE_LABELS.uploadsWaiting}${holdSuffix}`;
}

function describeOfflinePopoverTitle(
  input: SyncStatusPopoverTitleInput,
): string {
  if (input.downloads.status === "unreadable") {
    return POPOVER_TITLE_LABELS.unableToCheckDownloads;
  }
  if (input.title !== SYNC_STATUS_OFFLINE_SYNCED_LABEL) {
    return input.title;
  }
  const holdSuffix = describeSyncHold({
    online: false,
    syncPaused: input.pausedOrganizationCount > 0,
  });
  if (input.downloads.status === "read" && input.downloads.pending > 0) {
    return describePendingDownloadsTitle(input, input.downloads, holdSuffix);
  }
  if (input.uploadingFileCount > 0) {
    return describeUploadsTitle(input, holdSuffix);
  }
  return input.title;
}

/**
 * The popover header line. The always-visible tray glyph does not query the
 * download queue, so `sync.title` can read "All changes synced" while incoming
 * items are still queued or a short lane run has not passed the hold delay.
 * Once the popover opens and reads downloads, keep the heading truthful.
 */
export function describeSyncStatusPopoverTitle(
  input: SyncStatusPopoverTitleInput,
): string {
  if (input.unavailableReason !== null) return input.title;
  if (input.status === "offline") return describeOfflinePopoverTitle(input);
  if (input.status !== "synced" && input.status !== "syncing") {
    return input.title;
  }
  if (input.downloads.status === "unreadable") {
    return POPOVER_TITLE_LABELS.unableToCheckDownloads;
  }
  const holdSuffix = describeSyncHold({
    online: input.online,
    syncPaused: input.pausedOrganizationCount > 0,
  });
  if (input.downloads.status === "read" && input.downloads.pending > 0) {
    return describePendingDownloadsTitle(input, input.downloads, holdSuffix);
  }
  if (input.uploadingFileCount > 0) {
    return describeUploadsTitle(input, holdSuffix);
  }
  if (input.status === "synced" && input.lanes.running > 0) {
    return `${POPOVER_TITLE_LABELS.syncingUpdates}${holdSuffix}`;
  }
  return input.title;
}

/** What holds or waits on this device, as the popover's lines count it. */
export interface SyncStatusCounts {
  /** Why nothing on this device can sync until the user acts, if so. */
  readonly unavailableReason: SyncUnavailableReason | null;
  /** Aggregate unflushed write-operation count. */
  readonly pendingWriteCount: number;
  /** Blocked write-queue items (amber holds). */
  readonly blockedWriteCount?: number | undefined;
  /** Terminally failed write-queue items (red errors). */
  readonly failedWriteCount?: number | undefined;
  /** Write-queue items waiting for confirmation of a changed folder location. */
  readonly heldPlaceCount?: number | undefined;
  /** Write-queue items waiting for two-factor authentication. */
  readonly twoFactorRequiredCount?: number | undefined;
  /** Items (orphans, retained folders, pending folder moves) in Recovery. */
  readonly recoveryItemCount?: number | undefined;
  /** Dismissible local sync notices waiting in Recovery. */
  readonly recoveryNoticeCount?: number | undefined;
  /**
   * The sync coordinator's lanes as the status reports them: none while
   * offline, and without the failures carried back from being offline.
   */
  readonly lanes: SyncLaneSummary;
  /** Organizations whose sync is paused on this device. */
  readonly pausedOrganizationCount: number;
  /** Quiet transient retries persisted past the reconnect grace window. */
  readonly reconnecting?: boolean | undefined;
}

interface SyncStatusDetailsInput extends SyncStatusCounts {
  readonly downloads: DownloadQueueSummary;
  /** Files imported into the Explorer that have not finished uploading. */
  readonly uploadingFileCount: number;
}

function describeDownloadsSummary(downloads: DownloadQueueSummary): string {
  switch (downloads.status) {
    case "loading":
      return DETAIL_LABELS.downloadsLoading;
    case "unreadable":
      return `${DETAIL_LABELS.downloadsUnreadable} — ${downloads.message}`;
    case "read":
      if (downloads.pending === 0) return DETAIL_LABELS.downloadsNone;
      return `${DETAIL_LABELS.downloads} ${downloads.pending} ${DETAIL_LABELS.downloadsWaitingSuffix}`;
  }
}

function describeDownloadFailure(
  downloads: DownloadQueueSummary,
): string | null {
  if (downloads.status !== "read" || downloads.failed === 0) return null;
  const failed = counted(downloads.failed, DETAIL_LABELS.downloadFailed);
  return downloads.firstError ? `${failed} — ${downloads.firstError}` : failed;
}

function describeSyncTasksSummary(
  lanes: SyncLaneSummary,
  reconnecting: boolean,
): string {
  if (reconnecting) return DETAIL_LABELS.syncTasksRetrying;
  if (lanes.running === 0) return DETAIL_LABELS.syncTasksIdle;
  return `${DETAIL_LABELS.syncTasks} ${lanes.running} ${DETAIL_LABELS.syncTasksRunningSuffix}`;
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
  if ((input.heldPlaceCount ?? 0) > 0) {
    lines.push(counted(input.heldPlaceCount ?? 0, DETAIL_LABELS.heldPlace));
  }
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
 * The popover's lines below the status. The three steady summary rows
 * (outgoing changes, downloads, and sync tasks) always occupy fixed slots so
 * incoming sync bursts do not resize the popover; attention rows follow below.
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
    describeDownloadsSummary(input.downloads),
    describeSyncTasksSummary(input.lanes, input.reconnecting ?? false),
    ...describeWriteAndRecoveryAttention(input),
  ];
  const downloadFailure = describeDownloadFailure(input.downloads);
  if (downloadFailure) {
    lines.push(downloadFailure);
  }
  if (input.uploadingFileCount > 0) {
    lines.push(
      `${DETAIL_LABELS.uploading} ${counted(input.uploadingFileCount, DETAIL_LABELS.file)}`,
    );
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
  readonly twoFactorRequiredCount?: number | undefined;
  readonly recoveryTotalCount?: number | undefined;
}

/**
 * The popover's actions: Sync now, persistent attention links (Update billing,
 * Enable 2FA, Open Recovery), and the steady Explorer transfer/sync links
 * (Open Outgoing, View downloads, View sync lanes). Keeping the Explorer links
 * always present prevents buttons from disappearing mid-sync or shifting the
 * popover's height, and lets users inspect download/upload/lane history at any
 * time. None while this device's data cannot be read.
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
  actions.push("outgoing", "downloads", "sync-lanes");
  return actions;
}
