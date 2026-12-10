import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import type {
  ContainerDocumentObjectSyncState,
  ContainerDocumentQueries,
  ContainerNode,
} from "@tearleads/client-sdk";
import {
  createContainerDocumentObjectSyncState,
  DEFAULT_DOCUMENT_KIND,
  type DocumentSummary,
  getStoredDocumentTypeLabel,
  type StoredDocumentKind,
} from "@tearleads/client-sdk";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  MiniAppButton,
  MiniAppHeader,
  MiniAppHeaderCopy,
  MiniAppNoticeBanner,
  MiniAppPanel,
  MiniAppStatus,
} from "../../../../components/mini-app/MiniAppLayout";
import { getDocumentTypeDefinition } from "../../../../document-types/registry";
import {
  type DocumentFindInitialQueryContextValue,
  DocumentFindInitialQueryProvider,
} from "../../../../document-types/shared/find/DocumentFindInitialQuery";
import { getViewerRelativeContactDocumentLabel } from "../../../../stores/contacts/contactLabels";
import { isIgnorableDatabaseWorkerError } from "../../../../stores/explorer/documentRuntime";
import { useStableOrganizationIds } from "../../../../stores/sync-queues/useRecoverySummary";
import { isAttentionSyncStatus } from "../../../shared/explorer-items/ObjectSyncStateBadge";
import { getExplorerDocumentSubtitle } from "../../labels";
import { ExplorerSyncStateBadge } from "../../shared/ExplorerSyncStateBadge";
import {
  type DocumentAttentionBanner,
  type DocumentBannerActionId,
  getDocumentAttentionActionLabel,
  resolveDocumentAttentionBanner,
} from "../../shared/syncAttentionPresentation";
import type { ExplorerRecoveryActions } from "../recovery/useExplorerRecoveryDocumentActions";
import { getDocumentWriteQueueEntryKey } from "../sync/writeQueueItems";

export { getLinkedContainerDetails } from "./ExplorerLinkedContainers";

function getDocumentSummaryKind(
  documentSummary: Pick<DocumentSummary, "documentKind">,
): StoredDocumentKind {
  return documentSummary.documentKind ?? DEFAULT_DOCUMENT_KIND;
}

function useSelectedDocumentSyncState(params: {
  documentListRevision: number;
  documentQueries: ContainerDocumentQueries;
  logError: (message: string | Error, cause?: unknown) => void;
  selectedDocument: DocumentSummary;
}): {
  readonly loaded: boolean;
  readonly syncState: ContainerDocumentObjectSyncState;
} {
  const { documentListRevision, documentQueries, logError, selectedDocument } =
    params;
  const fallbackSyncState = useMemo(
    () =>
      createContainerDocumentObjectSyncState({
        localOnly: selectedDocument.documentId === null,
      }),
    [selectedDocument.documentId],
  );
  const [state, setState] = useState<{
    readonly loadedLocalId: string | null;
    readonly syncState: ContainerDocumentObjectSyncState;
  }>({ loadedLocalId: null, syncState: fallbackSyncState });
  const selectedDocumentIdRef = useRef(selectedDocument.id);

  useEffect(() => {
    let cancelled = false;
    const selectedDocumentChanged =
      selectedDocumentIdRef.current !== selectedDocument.id;
    selectedDocumentIdRef.current = selectedDocument.id;
    if (selectedDocumentChanged) {
      setState({ loadedLocalId: null, syncState: fallbackSyncState });
    }

    void documentQueries
      .loadDocumentSyncState(selectedDocument.id)
      .then((nextSyncState) => {
        if (!cancelled) {
          setState({
            loadedLocalId: selectedDocument.id,
            syncState: nextSyncState ?? fallbackSyncState,
          });
        }
      })
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }
        // Apply the fallback on the refresh path too (same document, new
        // revision), not only when the selected document changed — otherwise a
        // failed reload leaves stale sync status with no error surfaced.
        if (!isIgnorableDatabaseWorkerError(error)) {
          logError("Failed to load the explorer document sync state", error);
        }
        setState({
          loadedLocalId: selectedDocument.id,
          syncState: fallbackSyncState,
        });
      });

    return () => {
      cancelled = true;
    };
  }, [
    documentListRevision,
    documentQueries,
    fallbackSyncState,
    logError,
    selectedDocument.id,
  ]);

  return {
    loaded: state.loadedLocalId === selectedDocument.id,
    syncState: state.syncState,
  };
}

export interface ExplorerDocumentBannerControls {
  readonly canMove: boolean;
  readonly canSaveCopy: boolean;
  readonly openCopyDocumentModal: (localId: string) => void;
  readonly openDiscardLocalDocumentModal: (
    localId: string,
    discardKind?: "local-edits" | "local-copy",
  ) => void;
  readonly openMoveDocumentModal: (localId: string) => void;
  readonly openRestoreDocumentModal: (localId: string) => void;
  readonly openWriteQueueEntryRoute: (entryKey: string) => void;
  readonly recoveryActions: ExplorerRecoveryActions;
}

function runDocumentBannerAction(
  actionId: DocumentBannerActionId,
  controls: ExplorerDocumentBannerControls,
  documentId: string,
): void {
  switch (actionId) {
    case "restore":
      controls.openRestoreDocumentModal(documentId);
      return;
    case "move-to-folder":
      controls.openMoveDocumentModal(documentId);
      return;
    case "save-copy":
      controls.openCopyDocumentModal(documentId);
      return;
    case "retry-sync":
      void controls.recoveryActions.retryDocumentSync(documentId);
      return;
    case "cancel-move":
      void controls.recoveryActions.cancelDocumentMove(documentId);
      return;
    case "enable-2fa":
      controls.recoveryActions.openTwoFactorSettings();
      return;
    case "open-billing":
      controls.recoveryActions.openBillingSettings();
      return;
    case "inspect-outgoing":
      controls.openWriteQueueEntryRoute(
        getDocumentWriteQueueEntryKey(documentId),
      );
      return;
    case "discard-local-edits":
      controls.openDiscardLocalDocumentModal(documentId, "local-edits");
      return;
    case "discard-local-copy":
      controls.openDiscardLocalDocumentModal(documentId, "local-copy");
      return;
  }
}

function DocumentAttentionBannerView(params: {
  banner: DocumentAttentionBanner | null;
  controls?: ExplorerDocumentBannerControls | undefined;
  documentId: string;
}) {
  const { banner, controls, documentId } = params;
  if (!banner) return null;

  const renderedActions =
    controls && banner.actions.length > 0
      ? banner.actions.map((actionId) => (
          <MiniAppButton
            key={actionId}
            onClick={() =>
              runDocumentBannerAction(actionId, controls, documentId)
            }
            variant={
              actionId === "discard-local-copy" ||
              actionId === "discard-local-edits"
                ? "danger"
                : undefined
            }
          >
            {getDocumentAttentionActionLabel(actionId)}
          </MiniAppButton>
        ))
      : undefined;

  return (
    <MiniAppNoticeBanner
      actions={renderedActions}
      description={banner.description}
      title={banner.title}
      tone={banner.tone}
    />
  );
}

function useIsDetachedOrphanedDocument(params: {
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
  currentOrganizationId?: string | null | undefined;
  documentListRevision: number;
  documentQueries: ContainerDocumentQueries;
  selectedDocument: DocumentSummary;
}): boolean {
  const {
    accessibleOrganizationIds,
    currentOrganizationId,
    documentListRevision,
    documentQueries,
    selectedDocument,
  } = params;
  const [state, setState] = useState<{
    readonly detached: boolean;
    readonly localId: string | null;
  }>({ detached: false, localId: null });
  const stableAccessibleIds = useStableOrganizationIds(
    accessibleOrganizationIds,
  );

  useEffect(() => {
    if (
      selectedDocument.containerId !== null ||
      !stableAccessibleIds?.length ||
      typeof documentQueries.loadOrphanedDocumentSummary !== "function"
    ) {
      setState({ detached: false, localId: selectedDocument.id });
      return;
    }
    let cancelled = false;
    void documentQueries
      .loadOrphanedDocumentSummary({
        currentOrganizationId: currentOrganizationId ?? null,
        localId: selectedDocument.id,
      })
      .then((activeOrgSummary) => {
        if (!cancelled) {
          setState({
            detached: activeOrgSummary === null,
            localId: selectedDocument.id,
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setState({ detached: false, localId: selectedDocument.id });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    currentOrganizationId,
    documentListRevision,
    documentQueries,
    selectedDocument.containerId,
    selectedDocument.id,
    stableAccessibleIds,
  ]);

  return state.localId === selectedDocument.id && state.detached;
}

function ExplorerDocumentHeader(params: {
  containerName: string | null;
  documentKind: string;
  online: boolean;
  showHeaderSyncIndicator: boolean;
  syncState: ContainerDocumentObjectSyncState;
  title: string;
}) {
  const showSyncBadge =
    params.showHeaderSyncIndicator ||
    isAttentionSyncStatus(params.syncState.status);
  return (
    <MiniAppHeader>
      <MiniAppHeaderCopy>
        <strong>{params.title}</strong>
        <span>
          {getExplorerDocumentSubtitle({
            containerName: params.containerName,
            documentTypeLabel: getStoredDocumentTypeLabel(
              params.documentKind,
              APP_DOCUMENT_PROJECTOR_DEFINITIONS,
            ),
          })}
        </span>
      </MiniAppHeaderCopy>
      {showSyncBadge ? (
        <ExplorerSyncStateBadge
          online={params.online}
          syncState={params.syncState}
        />
      ) : null}
    </MiniAppHeader>
  );
}

function buildDocumentAttentionBanner(params: {
  bannerControls?: ExplorerDocumentBannerControls | undefined;
  inTrash: boolean;
  isDetachedOrganization: boolean;
  selectedDocument: DocumentSummary;
  syncState: ContainerDocumentObjectSyncState;
}): DocumentAttentionBanner | null {
  const { bannerControls, selectedDocument, syncState } = params;
  const hasPendingMove =
    syncState.refusalCode === "move_access_denied" ||
    syncState.refusalCode === "move_partially_applied" ||
    syncState.refusalCode === "destination_deleted";
  const hasDiscardableLocalEdits =
    selectedDocument.documentId !== null &&
    selectedDocument.containerId !== null &&
    !hasPendingMove &&
    (syncState.pendingUpdateCount > 0 || syncState.pendingAttachmentCount > 0);
  return resolveDocumentAttentionBanner({
    canMove: bannerControls?.canMove ?? false,
    canSaveCopy: bannerControls?.canSaveCopy ?? false,
    hasDiscardableLocalEdits,
    hasPendingMove,
    inTrash: params.inTrash,
    isDetachedOrganization: params.isDetachedOrganization,
    isOrphaned: selectedDocument.containerId === null,
    syncState,
  });
}

interface ExplorerDocumentDetailProps {
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
  bannerControls?: ExplorerDocumentBannerControls | undefined;
  currentOrganizationId?: string | null | undefined;
  currentSigningFingerprint: string | null | undefined;
  currentSelfContactLocalId: string | null | undefined;
  currentUserId: string | null | undefined;
  documentListRevision: number;
  documentQueries: ContainerDocumentQueries;
  inTrash?: boolean | undefined;
  initialEditing: boolean;
  initialFindQuery?: DocumentFindInitialQueryContextValue | null | undefined;
  logError: (message: string | Error, cause?: unknown) => void;
  nodes: ReadonlyArray<ContainerNode>;
  onInitialEditingConsumed: (localId: string) => void;
  online: boolean;
  readOnly: boolean;
  refreshError: string | null;
  selectedDocument: DocumentSummary;
  showHeaderSyncIndicator: boolean;
}

function useConsumeInitialDocumentEditing(params: {
  initialEditing: boolean;
  localId: string;
  onInitialEditingConsumed: (localId: string) => void;
  ready: boolean;
}) {
  const { initialEditing, localId, onInitialEditingConsumed, ready } = params;
  useEffect(() => {
    if (initialEditing && ready) {
      onInitialEditingConsumed(localId);
    }
  }, [initialEditing, localId, onInitialEditingConsumed, ready]);
}

export function ExplorerDocumentDetail(params: ExplorerDocumentDetailProps) {
  const selectedDocumentKind = getDocumentSummaryKind(params.selectedDocument);
  const selectedDocumentTitle = getViewerRelativeContactDocumentLabel({
    currentSigningFingerprint: params.currentSigningFingerprint,
    currentSelfContactLocalId: params.currentSelfContactLocalId,
    currentUserId: params.currentUserId,
    documentKind: selectedDocumentKind,
    fallbackLabel: params.selectedDocument.title,
    localId: params.selectedDocument.id,
  });
  const selectedDocumentContainer = params.selectedDocument.containerId
    ? params.nodes.find(
        (node) => node.id === params.selectedDocument.containerId,
      )
    : null;
  const { loaded: syncStateLoaded, syncState: selectedDocumentSyncState } =
    useSelectedDocumentSyncState({
      documentListRevision: params.documentListRevision,
      documentQueries: params.documentQueries,
      logError: params.logError,
      selectedDocument: params.selectedDocument,
    });
  const isDetachedOrganization = useIsDetachedOrphanedDocument({
    accessibleOrganizationIds: params.accessibleOrganizationIds,
    currentOrganizationId: params.currentOrganizationId,
    documentListRevision: params.documentListRevision,
    documentQueries: params.documentQueries,
    selectedDocument: params.selectedDocument,
  });
  const banner = buildDocumentAttentionBanner({
    bannerControls: params.bannerControls,
    inTrash: params.inTrash ?? false,
    isDetachedOrganization,
    selectedDocument: params.selectedDocument,
    syncState: selectedDocumentSyncState,
  });
  const effectiveReadOnly = params.readOnly || (banner?.readOnly ?? false);
  const editStateReady =
    syncStateLoaded || params.selectedDocument.documentId === null;
  const effectiveInitialEditing =
    !effectiveReadOnly && params.initialEditing && editStateReady;
  const SelectedDocumentApp =
    getDocumentTypeDefinition(selectedDocumentKind).App;
  useConsumeInitialDocumentEditing({
    initialEditing: params.initialEditing,
    localId: params.selectedDocument.id,
    onInitialEditingConsumed: params.onInitialEditingConsumed,
    ready: editStateReady,
  });

  return (
    <MiniAppPanel
      className="explorer-detail explorer-detail--note"
      key={params.selectedDocument.id}
    >
      <ExplorerDocumentHeader
        containerName={selectedDocumentContainer?.name ?? null}
        documentKind={selectedDocumentKind}
        online={params.online}
        showHeaderSyncIndicator={params.showHeaderSyncIndicator}
        syncState={selectedDocumentSyncState}
        title={selectedDocumentTitle}
      />
      {params.refreshError ? (
        <MiniAppStatus as="span" tone="error">
          {params.refreshError}
        </MiniAppStatus>
      ) : null}
      <DocumentAttentionBannerView
        banner={banner}
        controls={params.bannerControls}
        documentId={params.selectedDocument.id}
      />
      <div className="explorer-inline-note">
        <DocumentFindInitialQueryProvider
          value={params.initialFindQuery ?? null}
        >
          <SelectedDocumentApp
            initialEditing={effectiveInitialEditing}
            localId={params.selectedDocument.id}
            readOnly={effectiveReadOnly}
            {...(params.selectedDocument.containerId === null
              ? {}
              : { containerId: params.selectedDocument.containerId })}
            {...(params.selectedDocument.documentId === null
              ? {}
              : { documentId: params.selectedDocument.documentId })}
          />
        </DocumentFindInitialQueryProvider>
      </div>
    </MiniAppPanel>
  );
}
