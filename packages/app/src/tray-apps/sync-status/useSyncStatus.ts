import type { OrganizationBillingView } from "@tearleads/client-sdk";
import {
  type EngineUnsavedDocuments,
  loadEngineBilling,
} from "@tearleads/client-sdk/engine-workflows";
import { useCallback, useMemo } from "react";
import { useOrganizationBilling } from "../../providers/billing/BillingProvider";
import { useDatabase } from "../../providers/db/DatabaseProvider";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import { useIdentity } from "../../providers/identity/IdentityProvider";
import { useLocalKeyringLock } from "../../providers/local-keyring/LocalKeyringLockProvider";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import { useAccessibleOrganizationIds } from "../../providers/sdk/useAccessibleOrganizationIds";
import { useDomainDocumentQueries } from "../../providers/sdk/useDomainDocumentQueries";
import { usePausedOrganizationIds } from "../../providers/sdk/usePausedOrganizationIds";
import { useUnsavedDocuments } from "../../providers/sdk/useUnsavedDocuments";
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
  /** Write-queue items waiting for confirmation of a changed folder location. */
  readonly heldPlaceCount?: number | undefined;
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
  /** Quiet transient retries persisted past the reconnect grace window. */
  readonly reconnecting?: boolean | undefined;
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
  const { engineWait } = useDatabase();
  return resolveSyncUnavailableReason({
    databaseStatus,
    engineWait: engineWait ?? null,
    hasIdentity: identity.signingFingerprint !== null,
    identityRestoreSettled: identity.localIdentityRestoreSettled,
    identityTransitionInFlight: identity.identityTransitionInFlight,
    isLocked,
  });
}

/** Whether an organization other than the active one is billing-blocked. */
function useOtherBillingBlocked(appData: RuntimeSnapshot): boolean {
  const { organizations, syncBillingGate } = useTearleads();
  const engineClient = useIdentityEngineClient();
  const loadBlockedOrganizationBilling = useCallback(
    (organizationId: string) =>
      engineClient
        ? loadEngineBilling(engineClient, organizationId)
        : organizations.loadBillingForOrganization(organizationId),
    [engineClient, organizations],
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

function deriveSyncStatusSummary(params: {
  billingNeedsAttention: boolean;
  billingStatus: OrganizationBillingView["status"] | null;
  dbReady: boolean;
  lanes: ReturnType<typeof useSyncLaneHolds>["lanes"];
  online: boolean;
  otherOrganizationBillingBlocked: boolean;
  pausedOrganizationCount: number;
  queue: ReturnType<typeof usePendingWriteCount>;
  reconnecting: boolean;
  syncActive: boolean;
  unavailableReason: SyncUnavailableReason | null;
  unsavedDocuments: EngineUnsavedDocuments;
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
    reconnecting,
    syncActive,
    unavailableReason,
    unsavedDocuments,
    writesPaused,
  } = params;
  const status = resolveSyncStatus({
    unavailableReason,
    unsavedDocuments,
    billingNeedsAttention,
    otherOrganizationBillingBlocked,
    ready: dbReady && queue.loaded,
    pendingWriteCount: queue.count,
    failedWriteCount: queue.failedCount,
    queueReadError: queue.readError,
    failedLaneCount: lanes.failed,
    online,
    reconnecting,
    syncActive,
  });
  const title = describeSyncStatus({
    status,
    unavailableReason,
    unsavedDocuments,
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
  const accessibleOrganizationIds = useAccessibleOrganizationIds();
  const recovery = useRecoverySummary({
    accessibleOrganizationIds,
    currentOrganizationId: params.appData.auth.organizationId ?? null,
    dbReady: params.dbReady,
    defaultOrganizationId: params.appData.auth.defaultOrganizationId ?? null,
    documentQueries: params.documentQueries,
    domainScope: params.appData.state.domainScope,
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
 * The Sync Status tray app's data source. Reads the shared durable write queue
 * (`usePendingWriteCount`), active/other-org billing gates, recovery summary,
 * and sync-coordinator lanes so the tray agrees with Explorer and System Monitor.
 */
export function useSyncStatus(): SyncStatusResult {
  const appData = useTearleadsRuntime();
  const billing = useOrganizationBilling();
  const { domainScope, online } = appData.state;
  const dbReady = appData.infra.dbStatus === "ready";
  const unavailableReason = useSyncUnavailableReason(appData.infra.dbStatus);
  const documentQueries = useDomainDocumentQueries(appData);
  const { recoveryItemCount, recoveryNoticeCount } =
    useSyncStatusRecoveryCounts({ appData, dbReady, documentQueries });
  const queue = usePendingWriteCount(documentQueries, domainScope, dbReady);
  const pausedOrganizationIds = usePausedOrganizationIds();
  const {
    lanes,
    pausedOrganizationCount,
    reconnecting,
    syncActive,
    writesPaused,
  } = useSyncLaneHolds({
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
    reconnecting,
    syncActive,
    unavailableReason,
    unsavedDocuments: useUnsavedDocuments(),
    writesPaused,
  });
  const billingBlock = selectBillingBlock(
    billingNeedsAttention,
    otherOrganizationBillingBlocked,
  );
  return useMemo(
    () => ({
      billingBlock,
      blockedWriteCount: queue.blockedCount,
      failedWriteCount: queue.failedCount,
      heldPlaceCount: queue.heldPlaceCount,
      lanes,
      pausedOrganizationCount,
      pendingWriteCount: queue.count,
      queueReadFailed: queue.readError !== null,
      reconnecting,
      recoveryItemCount,
      recoveryNoticeCount,
      status,
      title,
      twoFactorRequiredCount: queue.twoFactorRequiredCount,
      unavailableReason,
    }),
    [
      billingBlock,
      lanes,
      pausedOrganizationCount,
      queue,
      reconnecting,
      recoveryItemCount,
      recoveryNoticeCount,
      status,
      title,
      unavailableReason,
    ],
  );
}
