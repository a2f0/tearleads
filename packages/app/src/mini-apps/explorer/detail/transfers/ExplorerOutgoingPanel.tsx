import type {
  ContainerDocumentQueries,
  ContainerNode,
  DomainScope,
  DomainSyncSnapshot,
  PendingWriteQueueItem,
} from "@tearleads/client-sdk";
import { useWindowRefreshMenuItem } from "@tearleads/windowing";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  MiniAppButton,
  MiniAppNoticeBanner,
  MiniAppPanel,
  MiniAppStatus,
} from "../../../../components/mini-app/MiniAppLayout";
import { useIdentityEngineClient } from "../../../../providers/engine/useIdentityEngineClient";
import { useDomainSyncSnapshot } from "../../../../providers/sdk/useDomainSyncSnapshot";
import { getOrCreateExplorerUploadHistory } from "../../../../stores/explorer/explorerUploadHistory";
import { getQueueItems } from "../../../../stores/sync-queues/queueReadMachine";
import { getOrCreatePendingWriteQueueStore } from "../../../../stores/sync-queues/syncQueueStores";
import { useQueueRead } from "../../../../stores/sync-queues/useQueueRead";
import { getExplorerUploadStatusText } from "../../hooks/explorerUploadState";
import type { ExplorerUploadManager } from "../../hooks/useExplorerUploadManager";
import {
  EXPLORER_LABELS,
  getExplorerUploadsSummaryLabel,
  getExplorerWriteQueueSummaryLabel,
} from "../../labels";
import { resolveWriteQueueEntryCapabilities } from "../../shared/syncAttentionPresentation";
import { useExplorerClearCompletedAction } from "../../toolbar/useExplorerClearCompletedAction";
import type { ExplorerRecoveryActions } from "../recovery/useExplorerRecoveryDocumentActions";
import {
  WriteQueueConfirmDialog,
  type WriteQueueConfirmMode,
  type WriteQueueDiscardMode,
} from "../sync/ExplorerWriteQueueConfirmDialog";
import {
  ExplorerWriteQueueEntryView,
  WriteQueueBlockers,
  WriteQueueLoadError,
} from "../sync/ExplorerWriteQueueViews";
import {
  useWriteQueueActions,
  type WriteQueueActions,
} from "../sync/useWriteQueueActions";
import {
  countWriteQueueWrites,
  getMoveReturnPath,
  getWriteQueueItemKey,
  getWriteQueueItemName,
} from "../sync/writeQueueItems";
import { ExplorerOutgoingTable } from "./ExplorerOutgoingTable";
import {
  deriveOutgoingRows,
  getCompletedOutgoingUploadIds,
  type OutgoingRow,
} from "./outgoingRows";
import { isOutstandingUploadStatus } from "./uploadTransfer";

const NO_ITEMS: ReadonlyArray<PendingWriteQueueItem> = [];

interface ExplorerOutgoingSharedProps {
  billingBlockedOrganizationId: string | null;
  billingBlockedOrganizationIds?: ReadonlySet<string> | undefined;
  isAuthenticated: boolean;
  nodes: ReadonlyArray<ContainerNode>;
  online: boolean;
  openContainerInfoRoute: (containerId: string) => void;
  openCopyDocumentModal?: ((localId: string) => void) | undefined;
  openDocument: (localId: string, containerId: string) => void;
  openWriteQueueEntryRoute: (entryKey: string) => void;
  organizationNamesById: ReadonlyMap<string, string>;
  recoveryActions?: ExplorerRecoveryActions | undefined;
  recoveryCount?: number | undefined;
  /**
   * The full (objectKind, namespace, localId) key of the write-queue entry
   * whose detail replaces the list, or null for the list.
   */
  selectedEntryKey: string | null;
  uploadManager: ExplorerUploadManager;
}

export interface ExplorerOutgoingViewProps
  extends ExplorerOutgoingSharedProps,
    WriteQueueActions {
  // Why the latest pending-write read failed, or null when it succeeded.
  error: string | null;
  loading: boolean;
  snapshot: DomainSyncSnapshot;
  writes: ReadonlyArray<PendingWriteQueueItem>;
}

function getOutgoingSummary(
  params: ExplorerOutgoingViewProps,
  rows: ReadonlyArray<OutgoingRow>,
): string {
  const writes =
    params.loading && params.writes.length === 0
      ? EXPLORER_LABELS.writeQueueSummaryLoading
      : params.error !== null
        ? EXPLORER_LABELS.writeQueueSummaryUnavailable
        : getExplorerWriteQueueSummaryLabel({
            objectCount: params.writes.length,
            writeCount: countWriteQueueWrites(params.writes),
          });
  const uploads = rows.flatMap((row) =>
    row.kind === "write" ? [] : [row.upload],
  );
  if (uploads.length === 0) return writes;
  const files = getExplorerUploadsSummaryLabel({
    outstandingCount: uploads.filter((upload) =>
      isOutstandingUploadStatus(upload.status),
    ).length,
    totalCount: uploads.length,
  });
  return `${writes} · ${files}`;
}

function OutgoingEmptyMessage(params: {
  error: string | null;
  loading: boolean;
}) {
  if (params.error !== null)
    return <WriteQueueLoadError error={params.error} />;
  return (
    <span role="status">
      {params.loading
        ? EXPLORER_LABELS.writeQueueLoading
        : EXPLORER_LABELS.outgoingEmpty}
    </span>
  );
}

interface ConfirmRequest {
  readonly item: PendingWriteQueueItem;
  readonly mode: WriteQueueConfirmMode;
}

function canCancelMove(item: PendingWriteQueueItem): boolean {
  const caps = resolveWriteQueueEntryCapabilities({
    billingBlocked: false,
    item,
  });
  return caps.canCancelDocumentMove || caps.canCancelContainerMove;
}

/**
 * The open question. One about a move shows the entry as it is now, and closes
 * when that move has ended.
 */
function useOutgoingConfirmRequest(
  writes: ReadonlyArray<PendingWriteQueueItem>,
) {
  const [request, setRequest] = useState<ConfirmRequest | null>(null);
  if (request?.mode !== "cancel-move") return [request, setRequest] as const;
  const key = getWriteQueueItemKey(request.item);
  const item = writes.find((write) => getWriteQueueItemKey(write) === key);
  if (item && canCancelMove(item)) {
    return [{ ...request, item }, setRequest] as const;
  }
  setRequest(null);
  return [null, setRequest] as const;
}

function useOutgoingConfirmExecution(params: ExplorerOutgoingViewProps) {
  const { discardPendingWrites, recoveryActions } = params;
  const cancelMove = useOutgoingCancelMove(recoveryActions);
  return useCallback(
    (request: ConfirmRequest) => {
      if (request.mode === "cancel-move") {
        cancelMove(request.item);
        return;
      }
      if (request.mode === "local-copy") {
        if (!recoveryActions) return;
        void recoveryActions.discardLocalDocument(
          request.item.localId,
          "local-copy",
        );
        return;
      }
      if (request.mode === "blocked-folder") {
        if (!recoveryActions) return;
        void recoveryActions.discardBlockedContainerCreate(
          request.item.localId,
        );
        return;
      }
      discardPendingWrites(request.item);
    },
    [cancelMove, discardPendingWrites, recoveryActions],
  );
}

function useOutgoingCancelMove(
  recoveryActions: ExplorerRecoveryActions | undefined,
) {
  return useCallback(
    (item: PendingWriteQueueItem) => {
      if (!recoveryActions) return;
      if (item.objectKind === "container") {
        void recoveryActions.cancelContainerMove(item.localId);
      } else if (item.objectKind === "document") {
        void recoveryActions.cancelDocumentMove(item.localId);
      }
    },
    [recoveryActions],
  );
}

function ExplorerOutgoingList(
  params: ExplorerOutgoingViewProps & {
    onCancelMove: ((item: PendingWriteQueueItem) => void) | undefined;
    onRequestDiscard: (
      item: PendingWriteQueueItem,
      mode?: WriteQueueDiscardMode,
    ) => void;
  },
) {
  const { uploadManager } = params;
  const rows = useMemo(
    () =>
      deriveOutgoingRows({
        billingBlockedOrganizationId: params.billingBlockedOrganizationId,
        billingBlockedOrganizationIds: params.billingBlockedOrganizationIds,
        lanes: params.snapshot.lanes,
        uploads: uploadManager.items,
        writes: params.writes,
      }),
    [
      params.billingBlockedOrganizationId,
      params.billingBlockedOrganizationIds,
      params.snapshot.lanes,
      params.writes,
      uploadManager.items,
    ],
  );
  const containerNamesById = useMemo(
    () => new Map(params.nodes.map((node) => [node.id, node.name])),
    [params.nodes],
  );
  const uploadStatusText = getExplorerUploadStatusText(
    uploadManager.run,
    uploadManager.queuedFileCount,
  );
  const recoveryCount = params.recoveryCount ?? 0;

  return (
    <>
      <MiniAppStatus>{getOutgoingSummary(params, rows)}</MiniAppStatus>
      {recoveryCount > 0 && params.recoveryActions ? (
        <MiniAppNoticeBanner
          actions={
            <MiniAppButton onClick={params.recoveryActions.openRecovery}>
              {EXPLORER_LABELS.writeQueueOpenRecoveryAction}
            </MiniAppButton>
          }
          description={EXPLORER_LABELS.writeQueueRecoveryBannerDescription}
          title={`${EXPLORER_LABELS.writeQueueRecoveryBannerTitle} (${recoveryCount})`}
          tone="warning"
        />
      ) : null}
      <WriteQueueBlockers
        billingBlockedOrganizationId={params.billingBlockedOrganizationId}
        billingBlockedOrganizationIds={params.billingBlockedOrganizationIds}
        isAuthenticated={params.isAuthenticated}
        online={params.online}
        organizationNamesById={params.organizationNamesById}
      />
      {/* Stops this window's queued and importing files; another Explorer
          window's files are listed but cancelled from that window. */}
      {uploadStatusText !== null &&
      (uploadManager.isImporting || uploadManager.queuedFileCount > 0) ? (
        <MiniAppStatus as="span" className="explorer-detail-import-status">
          {uploadStatusText}
          <MiniAppButton onClick={uploadManager.cancel} variant="ghost">
            {EXPLORER_LABELS.fileImportCancelAction}
          </MiniAppButton>
        </MiniAppStatus>
      ) : null}
      {/* With rows to show, a failed read is reported above them; without,
          in their place. */}
      {params.error !== null && rows.length > 0 ? (
        <MiniAppStatus tone="error">
          <WriteQueueLoadError error={params.error} />
        </MiniAppStatus>
      ) : null}
      <ExplorerOutgoingTable
        actions={{
          billingBlockedOrganizationId: params.billingBlockedOrganizationId,
          billingBlockedOrganizationIds: params.billingBlockedOrganizationIds,
          cancelMove: params.onCancelMove,
          canDiscardRecoveryObjects: Boolean(params.recoveryActions),
          containerNamesById,
          openContainerInfoRoute: params.openContainerInfoRoute,
          openDocument: params.openDocument,
          openRecovery: params.recoveryActions?.openRecovery,
          openWriteQueueEntryRoute: params.openWriteQueueEntryRoute,
          organizationNamesById: params.organizationNamesById,
          requestDiscardPendingWrites: params.onRequestDiscard,
          retryPendingWrites: params.retryPendingWrites,
        }}
        emptyMessage={
          <OutgoingEmptyMessage error={params.error} loading={params.loading} />
        }
        rows={rows}
      />
    </>
  );
}

/** The Outgoing tab's content, from what its panel read. */
export function ExplorerOutgoingView(params: ExplorerOutgoingViewProps) {
  const [confirmRequest, setConfirmRequest] = useOutgoingConfirmRequest(
    params.writes,
  );
  const executeConfirmed = useOutgoingConfirmExecution(params);
  const requestCancelMove = useCallback(
    (item: PendingWriteQueueItem) =>
      setConfirmRequest({ item, mode: "cancel-move" }),
    [setConfirmRequest],
  );
  const onCancelMove = params.recoveryActions ? requestCancelMove : undefined;
  const requestDiscard = useCallback(
    (
      item: PendingWriteQueueItem,
      mode: WriteQueueDiscardMode = "local-edits",
    ) => setConfirmRequest({ item, mode }),
    [setConfirmRequest],
  );

  return (
    <>
      {params.selectedEntryKey === null ? (
        <ExplorerOutgoingList
          {...params}
          onCancelMove={onCancelMove}
          onRequestDiscard={requestDiscard}
        />
      ) : (
        <ExplorerWriteQueueEntryView
          actions={{
            cancelMove: onCancelMove,
            canDiscardRecoveryObjects: Boolean(params.recoveryActions),
            openBilling: params.recoveryActions?.openBillingSettings,
            openContainerInfoRoute: params.openContainerInfoRoute,
            openCopyDocumentModal: params.openCopyDocumentModal,
            openDocument: params.openDocument,
            openRecovery: params.recoveryActions?.openRecovery,
            openTwoFactor: params.recoveryActions?.openTwoFactorSettings,
            requestDiscard,
            retryPendingWrites: params.retryPendingWrites,
          }}
          billingBlockedOrganizationId={params.billingBlockedOrganizationId}
          billingBlockedOrganizationIds={params.billingBlockedOrganizationIds}
          error={params.error}
          isAuthenticated={params.isAuthenticated}
          items={params.writes}
          loading={params.loading}
          nodes={params.nodes}
          online={params.online}
          organizationNamesById={params.organizationNamesById}
          selectedEntryKey={params.selectedEntryKey}
          snapshot={params.snapshot}
        />
      )}
      {confirmRequest ? (
        <WriteQueueConfirmDialog
          mode={confirmRequest.mode}
          name={getWriteQueueItemName(confirmRequest.item)}
          returnPath={getMoveReturnPath(
            params.nodes,
            confirmRequest.item.operations.find(({ kind }) => kind === "move")
              ?.returnContainerId,
          )}
          onCancel={() => setConfirmRequest(null)}
          onConfirm={() => {
            const current = confirmRequest;
            setConfirmRequest(null);
            executeConfirmed(current);
          }}
        />
      ) : null}
    </>
  );
}

interface ExplorerOutgoingPanelProps extends ExplorerOutgoingSharedProps {
  /** The queue is read only while the database is open. */
  dbReady: boolean;
  documentQueries: ContainerDocumentQueries;
  domainScope: DomainScope;
}

/**
 * The diagnostics hub's Outgoing tab: what waits to leave this device, and
 * this session's uploads, in one table where each file appears once. A
 * selected write-queue entry replaces the table with its detail. The tab owns
 * Refresh, so it stays on the entry detail too.
 */
export function ExplorerOutgoingPanel({
  dbReady,
  documentQueries,
  domainScope,
  ...shared
}: ExplorerOutgoingPanelProps) {
  const snapshot = useDomainSyncSnapshot(domainScope);
  // The shared store follows sync and persistence signals itself, so this
  // tab, the Sync Status tray app, and System Monitor read the queue once.
  // Like them, the tab reads only while the database is open, so a read
  // that fails on a closed database never reaches their shared state.
  const state = useQueueRead(
    getOrCreatePendingWriteQueueStore(domainScope),
    dbReady ? documentQueries : null,
  );
  const engineClient = useIdentityEngineClient();
  const actions = useWriteQueueActions(documentQueries);
  const writes = state.status === "failed" ? NO_ITEMS : getQueueItems(state);
  // Only standalone completed uploads render as Complete in the table; an
  // uploaded file whose document later acquired a pending write reads as that
  // queued write instead, so clear only the standalone Complete rows.
  const completedUploadIds = useMemo(
    () =>
      getCompletedOutgoingUploadIds({
        uploads: shared.uploadManager.items,
        writes,
      }),
    [shared.uploadManager.items, writes],
  );
  const completedUploadIdsRef = useRef(completedUploadIds);
  useLayoutEffect(() => {
    completedUploadIdsRef.current = completedUploadIds;
  }, [completedUploadIds]);
  const handleRefresh = useCallback(() => {
    void engineClient
      ?.dispatch({ method: "syncNow", resetBackoff: true })
      .catch(() => undefined);
  }, [engineClient]);
  const handleClearCompleted = useCallback(() => {
    const ids = completedUploadIdsRef.current;
    if (ids.length === 0) return;
    getOrCreateExplorerUploadHistory(domainScope).clearCompleted(new Set(ids));
  }, [domainScope]);
  // The same Refresh as Incoming: re-request sync for the scope, which
  // re-drives each imported file's existing upload (never re-importing it)
  // and every queued write, an entry's included.
  useWindowRefreshMenuItem({
    disabled: !shared.online || !shared.isAuthenticated,
    onRefresh: handleRefresh,
    priority: 200,
  });
  useExplorerClearCompletedAction({
    disabled: completedUploadIds.length === 0,
    id: "explorer-outgoing-clear-completed",
    label: EXPLORER_LABELS.outgoingClearCompletedAction,
    onClear: handleClearCompleted,
    show: shared.selectedEntryKey === null,
  });

  return (
    <MiniAppPanel className="explorer-detail explorer-detail--outgoing" scroll>
      <ExplorerOutgoingView
        {...shared}
        {...actions}
        // A failed read shows its error in place of the rows it could not
        // refresh.
        error={state.status === "failed" ? state.message : null}
        loading={state.status === "loading"}
        snapshot={snapshot}
        writes={writes}
      />
    </MiniAppPanel>
  );
}
