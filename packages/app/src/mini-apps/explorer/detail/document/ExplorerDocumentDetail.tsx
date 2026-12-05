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
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "../../../../document-types/projectors";
import { getDocumentTypeDefinition } from "../../../../document-types/registry";
import { getViewerRelativeContactDocumentLabel } from "../../../../stores/contacts/contactLabels";
import { isIgnorableDatabaseWorkerError } from "../../../../stores/explorer/documentRuntime";
import { isAttentionSyncStatus } from "../../../shared/explorer-items/ObjectSyncStateBadge";
import type { ExplorerRecoveryActions } from "../../hooks/useExplorerRecoveryDocumentActions";
import { getExplorerDocumentSubtitle } from "../../labels";
import { ExplorerSyncStateBadge } from "../../shared/ExplorerSyncStateBadge";
import {
  type DocumentBannerActionId,
  getDocumentAttentionActionLabel,
  resolveDocumentAttentionBanner,
} from "../../shared/syncAttentionPresentation";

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
}): ContainerDocumentObjectSyncState {
  const { documentListRevision, documentQueries, logError, selectedDocument } =
    params;
  const fallbackSyncState = useMemo(
    () =>
      createContainerDocumentObjectSyncState({
        localOnly: selectedDocument.documentId === null,
      }),
    [selectedDocument.documentId],
  );
  const [syncState, setSyncState] = useState(fallbackSyncState);
  const selectedDocumentIdRef = useRef(selectedDocument.id);

  useEffect(() => {
    let cancelled = false;
    const selectedDocumentChanged =
      selectedDocumentIdRef.current !== selectedDocument.id;
    selectedDocumentIdRef.current = selectedDocument.id;
    if (selectedDocumentChanged) {
      setSyncState(fallbackSyncState);
    }

    void documentQueries
      .loadDocumentSyncState(selectedDocument.id)
      .then((nextSyncState) => {
        if (!cancelled && nextSyncState) {
          setSyncState(nextSyncState);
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
        setSyncState(fallbackSyncState);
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

  return syncState;
}

export interface ExplorerDocumentBannerControls {
  readonly canMove: boolean;
  readonly canSaveCopy: boolean;
  readonly openCopyDocumentModal: (localId: string) => void;
  readonly openDiscardLocalDocumentModal: (localId: string) => void;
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
      controls.openWriteQueueEntryRoute(`document::${documentId}`);
      return;
    case "discard-local-edits":
    case "discard-local-copy":
      controls.openDiscardLocalDocumentModal(documentId);
      return;
  }
}

function DocumentAttentionBannerView(params: {
  controls?: ExplorerDocumentBannerControls | undefined;
  selectedDocument: DocumentSummary;
  syncState: ContainerDocumentObjectSyncState;
  inTrash: boolean;
  isDetachedOrganization: boolean;
}) {
  const {
    controls,
    inTrash,
    isDetachedOrganization,
    selectedDocument,
    syncState,
  } = params;
  const hasPendingMove =
    syncState.refusalCode === "move_access_denied" ||
    syncState.refusalCode === "move_partially_applied" ||
    syncState.refusalCode === "destination_deleted";
  const hasDiscardableLocalEdits =
    selectedDocument.documentId !== null &&
    selectedDocument.containerId !== null &&
    !hasPendingMove &&
    (syncState.pendingUpdateCount > 0 ||
      syncState.pendingAttachmentCount > 0 ||
      syncState.status === "error");
  const banner = resolveDocumentAttentionBanner({
    canMove: controls?.canMove ?? false,
    canSaveCopy: controls?.canSaveCopy ?? false,
    hasDiscardableLocalEdits,
    hasPendingMove,
    inTrash,
    isDetachedOrganization,
    isOrphaned: selectedDocument.containerId === null,
    syncState,
  });
  if (!banner) return null;

  const renderedActions =
    controls && banner.actions.length > 0
      ? banner.actions.map((actionId) => (
          <MiniAppButton
            key={actionId}
            onClick={() =>
              runDocumentBannerAction(actionId, controls, selectedDocument.id)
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
  const [detached, setDetached] = useState(false);
  const accessibleKey = (accessibleOrganizationIds ?? []).join("\u0000");

  useEffect(() => {
    if (
      selectedDocument.containerId !== null ||
      accessibleKey.length === 0 ||
      typeof documentQueries.loadOrphanedDocumentSummary !== "function"
    ) {
      setDetached(false);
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
          setDetached(activeOrgSummary === null);
        }
      })
      .catch(() => {
        if (!cancelled) setDetached(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    accessibleKey,
    currentOrganizationId,
    documentListRevision,
    documentQueries,
    selectedDocument.containerId,
    selectedDocument.id,
  ]);

  return detached;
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

export function ExplorerDocumentDetail(params: {
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
  bannerControls?: ExplorerDocumentBannerControls | undefined;
  currentOrganizationId?: string | null | undefined;
  currentSigningFingerprint: string | null | undefined;
  currentSelfContactLocalId: string | null | undefined;
  currentUserId: string | null | undefined;
  documentListRevision: number;
  documentQueries: ContainerDocumentQueries;
  initialEditing: boolean;
  logError: (message: string | Error, cause?: unknown) => void;
  nodes: ReadonlyArray<ContainerNode>;
  onInitialEditingConsumed: (localId: string) => void;
  online: boolean;
  readOnly: boolean;
  refreshError: string | null;
  selectedDocument: DocumentSummary;
  showHeaderSyncIndicator: boolean;
}) {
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
  const selectedDocumentSyncState = useSelectedDocumentSyncState({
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
  const banner = resolveDocumentAttentionBanner({
    canMove: params.bannerControls?.canMove ?? false,
    canSaveCopy: params.bannerControls?.canSaveCopy ?? false,
    hasDiscardableLocalEdits: false,
    hasPendingMove: false,
    inTrash: params.readOnly,
    isDetachedOrganization,
    isOrphaned: params.selectedDocument.containerId === null,
    syncState: selectedDocumentSyncState,
  });
  const effectiveReadOnly = params.readOnly || (banner?.readOnly ?? false);
  const SelectedDocumentApp =
    getDocumentTypeDefinition(selectedDocumentKind).App;
  useEffect(() => {
    if (params.initialEditing) {
      params.onInitialEditingConsumed(params.selectedDocument.id);
    }
  }, [
    params.initialEditing,
    params.onInitialEditingConsumed,
    params.selectedDocument.id,
  ]);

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
        controls={params.bannerControls}
        inTrash={params.readOnly}
        isDetachedOrganization={isDetachedOrganization}
        selectedDocument={params.selectedDocument}
        syncState={selectedDocumentSyncState}
      />
      <div className="explorer-inline-note">
        <SelectedDocumentApp
          initialEditing={effectiveReadOnly ? false : params.initialEditing}
          localId={params.selectedDocument.id}
          readOnly={effectiveReadOnly}
          {...(params.selectedDocument.containerId === null
            ? {}
            : { containerId: params.selectedDocument.containerId })}
          {...(params.selectedDocument.documentId === null
            ? {}
            : { documentId: params.selectedDocument.documentId })}
        />
      </div>
    </MiniAppPanel>
  );
}
