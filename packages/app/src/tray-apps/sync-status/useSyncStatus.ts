import { useCallback, useMemo } from "react";
import { useOrganizationBilling } from "../../providers/billing/BillingProvider";
import { useIdentity } from "../../providers/identity/IdentityProvider";
import { useLocalKeyringLock } from "../../providers/local-keyring/LocalKeyringLockProvider";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import { useDomainDocumentQueries } from "../../providers/sdk/useDomainDocumentQueries";
import { usePausedOrganizationIds } from "../../providers/sdk/usePausedOrganizationIds";
import { useRecoverySummary } from "../../stores/sync-queues/useRecoverySummary";
import type { SyncLaneSummary } from "./syncActivityModel";
import {
  type BillingBlockScope,
  describeSyncStatus,
  resolveSyncStatus,
  resolveSyncUnavailableReason,
  type SyncStatus,
  type SyncUnavailableReason,
  selectBillingBlock,
} from "./syncStatusModel";
import { useOtherOrganizationBillingBlocked } from "./useOtherOrganizationBillingBlock";
import { usePendingWriteCount } from "./usePendingWriteCount";
import { useSyncLaneHolds } from "./useSyncLaneHolds";

export interface SyncStatusResult {
  readonly status: SyncStatus;
  readonly title: string;
  /** Aggregate unflushed write-operation count; drives the "Open Outgoing" link. */
  readonly pendingWriteCount: number;
  /** Blocked write-queue items (amber holds). */
  readonly blockedWriteCount?: number | undefined;
  /** Terminally failed write-queue items (red errors). */
  readonly failedWriteCount?: number | undefined;
  /** Write-queue items waiting for two-factor authentication. */
  readonly twoFactorRequiredCount?: number | undefined;
  /** Items (orphans, retained folders, pending folder moves) in Recovery. */
  readonly recoveryItemCount?: number | undefined;
  /** Dismissible local sync notices waiting in Recovery. */
  readonly recoveryNoticeCount?: number | undefined;
  /** The latest write-queue read failed; the queue view shows why. */
  readonly queueReadFailed: boolean;
  /**
   * The sync coordinator's lanes as the status reports them: none while
   * offline, and without the failures carried back from being offline.
   */
  readonly lanes: SyncLaneSummary;
  /** Whose billing paused sync, if any organization's did. */
  readonly billingBlock: BillingBlockScope | null;
  /** Organizations whose sync is paused on this device. */
  readonly pausedOrganizationCount: number;
  /** Why nothing on this device can sync until the user acts, if so. */
  readonly unavailableReason: SyncUnavailableReason | null;
}

type RuntimeSnapshot = ReturnType<typeof useTearleadsRuntime>;

/** Why nothing on this device can sync until the user acts, if so. */
function useSyncUnavailableReason(
  databaseStatus: RuntimeSnapshot["infra"]["dbStatus"],
): SyncUnavailableReason | null {
  const { isLocked } = useLocalKeyringLock();
  const identity = useIdentity();
  return resolveSyncUnavailableReason({
    databaseStatus,
    hasIdentity: identity.signingFingerprint !== null,
    identityRestoreSettled: identity.localIdentityRestoreSettled,
    identityTransitionInFlight: identity.identityTransitionInFlight,
    isLocked,
  });
}

/** Whether an organization other than the active one is billing-blocked. */
function useOtherBillingBlocked(appData: RuntimeSnapshot): boolean {
  const { organizations, syncBillingGate } = useTearleads();
  const loadBlockedOrganizationBilling = useCallback(
    (organizationId: string) =>
      organizations.loadBillingForOrganization(organizationId),
    [organizations],
  );
  return useOtherOrganizationBillingBlocked({
    activeOrganizationId: appData.auth.organizationId,
    gate: syncBillingGate,
    // The gate outlives a logout, so its blocks are scoped to the session that
    // earned them rather than leaking into the next identity.
    identityKey: appData.auth.isAuthenticated ? appData.auth.userId : null,
    loadBilling: loadBlockedOrganizationBilling,
  });
}

/**
 * The Sync Status tray app's data source. It reads the durable write queue
 * through the store the Explorer "Write Queue" panel shares (see
 * `usePendingWriteCount`), treating a non-empty queue
 * as unflushed local data, and takes billing from the shared
 * `useOrganizationBilling` snapshot, so the widget agrees with the Explorer and
 * the billing banner about whether the org can sync. That snapshot is scoped to
 * the active organization while the queue is identity-wide, so the sync billing
 * gate covers the rest (see `useOtherOrganizationBillingBlocked`): an
 * organization whose billing lapsed raises the warning even when it is not the
 * one currently switched to. The sync coordinator's lanes add what the queue
 * cannot show: sync work running (held, so short runs do not blink the glyph)
 * and sync tasks failing, including pulls. Failures recorded while offline are
 * left out after the reconnect while a retry revisits them (see
 * `useLastOfflineWindow`). With no identity on this device, or its keys
 * locked, there is nothing to read, so the status says what the user can do
 * rather than waiting on a read. A database that failed to open still reads
 * as checking (see `resolveSyncUnavailableReason`).
 */
function deriveSyncStatusSummary(params: {
  billingNeedsAttention: boolean;
  billingStatus: ReturnType<
    typeof useOrganizationBilling
  >["view"] extends infer V
    ? V extends { status: infer S }
      ? S | null
      : null
    : null;
  dbReady: boolean;
  lanes: ReturnType<typeof useSyncLaneHolds>["lanes"];
  online: boolean;
  otherOrganizationBillingBlocked: boolean;
  pausedOrganizationCount: number;
  queue: ReturnType<typeof usePendingWriteCount>;
  syncActive: boolean;
  unavailableReason: SyncUnavailableReason | null;
  writesPaused: boolean;
}) {
  const {
    billingNeedsAttention,
    billingStatus,
    dbReady,
    lanes,
    online,
    otherOrganizationBillingBlocked,
    pausedOrganizationCount,
    queue,
    syncActive,
    unavailableReason,
    writesPaused,
  } = params;
  const status = resolveSyncStatus({
    unavailableReason,
    billingNeedsAttention,
    otherOrganizationBillingBlocked,
    ready: dbReady && queue.loaded,
    pendingWriteCount: queue.count,
    failedWriteCount: queue.failedCount,
    queueReadError: queue.readError,
    failedLaneCount: lanes.failed,
    syncActive,
  });
  const title = describeSyncStatus({
    status,
    unavailableReason,
    pendingWriteCount: queue.count,
    failedWriteCount: queue.failedCount,
    firstWriteError: queue.firstError,
    queueReadError: queue.readError,
    failedLaneCount: lanes.failed,
    firstLaneError: lanes.firstError,
    syncActive,
    online,
    syncPaused: pausedOrganizationCount > 0,
    writesPaused,
    blockedWriteCount: queue.blockedCount,
    billingStatus,
    billingBlockScope: billingNeedsAttention ? "active" : "other",
  });
  return { status, title };
}

function useSyncStatusRecoveryCounts(params: {
  appData: ReturnType<typeof useTearleadsRuntime>;
  dbReady: boolean;
  documentQueries: ReturnType<typeof useDomainDocumentQueries>;
}) {
  const tearleads = useTearleads();
  const listLocalOrganizations = useCallback(
    () => tearleads.organizations.listLocalOrganizations(),
    [tearleads],
  );
  const recovery = useRecoverySummary({
    currentOrganizationId: params.appData.auth.organizationId ?? null,
    dbReady: params.dbReady,
    defaultOrganizationId: params.appData.auth.defaultOrganizationId ?? null,
    documentQueries: params.documentQueries,
    domainScope: params.appData.state.domainScope,
    listLocalOrganizations,
  });
  return {
    recoveryItemCount:
      recovery.summary.orphanedDocumentCount +
      recovery.summary.retainedFolderCount +
      recovery.summary.pendingFolderMoveCount,
    recoveryNoticeCount: recovery.summary.noticeCount,
  };
}

/**
 * Live sync status for the system tray: status glyph, hover label, and the
 * counts the popover renders.
 */
export function useSyncStatus(): SyncStatusResult {
  const appData = useTearleadsRuntime();
  const billing = useOrganizationBilling();
  const domainScope = appData.state.domainScope;
  const dbReady = appData.infra.dbStatus === "ready";
  const online = appData.state.online;
  const unavailableReason = useSyncUnavailableReason(appData.infra.dbStatus);
  const documentQueries = useDomainDocumentQueries(appData);
  const { recoveryItemCount, recoveryNoticeCount } =
    useSyncStatusRecoveryCounts({ appData, dbReady, documentQueries });
  const queue = usePendingWriteCount(documentQueries, domainScope, dbReady);
  const pausedOrganizationIds = usePausedOrganizationIds();
  const { lanes, pausedOrganizationCount, syncActive, writesPaused } =
    useSyncLaneHolds({
      dbReady,
      pausedOrganizationIds,
      domainScope,
      online,
      writeOrganizationIds: queue.organizationIds,
    });
  const billingNeedsAttention = billing.view?.needsAttention ?? false;
  const otherOrganizationBillingBlocked = useOtherBillingBlocked(appData);
  const { status, title } = deriveSyncStatusSummary({
    billingNeedsAttention,
    billingStatus: billing.view?.status ?? null,
    dbReady,
    lanes,
    online,
    otherOrganizationBillingBlocked,
    pausedOrganizationCount,
    queue,
    syncActive,
    unavailableReason,
    writesPaused,
  });
  const queueReadFailed = queue.readError !== null;
  const billingBlock = selectBillingBlock(
    billingNeedsAttention,
    otherOrganizationBillingBlocked,
  );

  return useMemo(
    () => ({
      status,
      title,
      pendingWriteCount: queue.count,
      blockedWriteCount: queue.blockedCount,
      failedWriteCount: queue.failedCount,
      twoFactorRequiredCount: queue.twoFactorRequiredCount,
      recoveryItemCount,
      recoveryNoticeCount,
      queueReadFailed,
      lanes,
      billingBlock,
      pausedOrganizationCount,
      unavailableReason,
    }),
    [
      billingBlock,
      lanes,
      pausedOrganizationCount,
      queue.blockedCount,
      queue.count,
      queue.failedCount,
      queue.twoFactorRequiredCount,
      queueReadFailed,
      recoveryItemCount,
      recoveryNoticeCount,
      status,
      title,
      unavailableReason,
    ],
  );
}
