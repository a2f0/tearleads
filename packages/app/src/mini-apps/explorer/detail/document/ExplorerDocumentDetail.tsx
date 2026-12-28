import type {
  ContainerDocumentObjectSyncState,
  ContainerDocumentQueries,
  ContainerNode,
} from "@tearleads/client-sdk";
import {
  createContainerDocumentObjectSyncState,
  DEFAULT_DOCUMENT_KIND,
  type DocumentSummary,
  type StoredDocumentKind,
} from "@tearleads/client-sdk";
import { useCompactRoutedMode } from "@tearleads/windowing";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  MiniAppPanel,
  MiniAppStatus,
} from "../../../../components/mini-app/MiniAppLayout";
import { DocumentSecurityIncidentBanner } from "../../../../components/security-incidents/ObjectSecurityIncidentBanner";
import { getDocumentTypeDefinition } from "../../../../document-types/registry";
import {
  type DocumentFindInitialQueryContextValue,
  DocumentFindInitialQueryProvider,
} from "../../../../document-types/shared/find/DocumentFindInitialQuery";
import { DocumentFindHeaderSlotProvider } from "../../../../document-types/shared/find/DocumentFindScope";
import { getViewerRelativeContactDocumentLabel } from "../../../../stores/contacts/contactLabels";
import { isIgnorableDatabaseWorkerError } from "../../../../stores/explorer/documentRuntime";
import { useStableOrganizationIds } from "../../../../stores/sync-queues/useRecoverySummary";
import { useSettledRevision } from "../../../../utils/useSettledRevision";
import {
  type DocumentAttentionBanner,
  resolveDocumentAttentionBanner,
} from "../../shared/syncAttentionPresentation";
import {
  DocumentAttentionBannerView,
  type ExplorerDocumentBannerControls,
} from "../recovery/ExplorerDocumentAttentionBanner";
import { ExplorerDocumentRowPlace } from "../row-detail/ExplorerDocumentRowPlace";
import { formatHeldPlacePathFromNodes } from "../sync/writeQueueItems";
import {
  ExplorerDocumentHeader,
  type ExplorerDocumentMenuOpener,
} from "./ExplorerDocumentHeader";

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
  const [isLoading, setIsLoading] = useState(false);
  const settledDocumentListRevision = useSettledRevision(
    documentListRevision,
    isLoading,
  );
  const selectedDocumentIdRef = useRef(selectedDocument.id);

  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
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
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    settledDocumentListRevision,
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
  const [isLoading, setIsLoading] = useState(false);
  const settledDocumentListRevision = useSettledRevision(
    documentListRevision,
    isLoading,
  );
  const stableAccessibleIds = useStableOrganizationIds(
    accessibleOrganizationIds,
  );

  useEffect(() => {
    if (
      selectedDocument.containerId !== null ||
      !stableAccessibleIds?.length ||
      typeof documentQueries.loadOrphanedDocumentSummary !== "function"
    ) {
      setIsLoading(false);
      setState({ detached: false, localId: selectedDocument.id });
      return;
    }
    let cancelled = false;
    setIsLoading(true);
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
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    currentOrganizationId,
    settledDocumentListRevision,
    documentQueries,
    selectedDocument.containerId,
    selectedDocument.id,
    stableAccessibleIds,
  ]);

  return state.localId === selectedDocument.id && state.detached;
}

function buildDocumentAttentionBanner(params: {
  bannerControls?: ExplorerDocumentBannerControls | undefined;
  inTrash: boolean;
  isDetachedOrganization: boolean;
  nodes: ReadonlyArray<ContainerNode>;
  selectedDocument: DocumentSummary;
  syncState: ContainerDocumentObjectSyncState;
}): DocumentAttentionBanner | null {
  const { bannerControls, selectedDocument, syncState } = params;
  const hasPendingMove =
    syncState.refusedMove !== undefined ||
    syncState.refusalCode === "move_access_denied" ||
    syncState.refusalCode === "move_partially_applied" ||
    syncState.refusalCode === "destination_deleted";
  const hasDiscardableLocalEdits =
    selectedDocument.documentId !== null &&
    selectedDocument.containerId !== null &&
    !hasPendingMove &&
    (syncState.pendingUpdateCount > 0 || syncState.pendingAttachmentCount > 0);
  const heldPlacePath = formatHeldPlacePathFromNodes(
    syncState.heldPlace,
    params.nodes,
  );
  return resolveDocumentAttentionBanner({
    canMove: bannerControls?.canMove ?? false,
    canSaveCopy: bannerControls?.canSaveCopy ?? false,
    hasDiscardableLocalEdits,
    hasPendingMove,
    ...(heldPlacePath.length > 0 ? { heldPlacePath } : {}),
    inTrash: params.inTrash,
    isDetachedOrganization: params.isDetachedOrganization,
    isLocalOnly: selectedDocument.documentId === null,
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
  onOpenMenu: ExplorerDocumentMenuOpener;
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

// The document's own app. Its Find box draws into the header's slot, and a
// folder search that opened it hands Find its query.
function ExplorerDocumentBody(params: {
  document: DocumentSummary;
  findSlot: HTMLElement | null;
  initialEditing: boolean;
  initialFindQuery: DocumentFindInitialQueryContextValue | null;
  readOnly: boolean;
}) {
  const { document } = params;
  const compactRoutedMode = useCompactRoutedMode();
  const DocumentApp = getDocumentTypeDefinition(
    getDocumentSummaryKind(document),
  ).App;
  return (
    <div className="explorer-inline-note">
      <DocumentFindHeaderSlotProvider
        compact={compactRoutedMode}
        target={params.findSlot}
      >
        <DocumentFindInitialQueryProvider value={params.initialFindQuery}>
          <ExplorerDocumentRowPlace document={document}>
            <DocumentApp
              initialEditing={params.initialEditing}
              localId={document.id}
              readOnly={params.readOnly}
              {...(document.containerId === null
                ? {}
                : { containerId: document.containerId })}
              {...(document.documentId === null
                ? {}
                : { documentId: document.documentId })}
            />
          </ExplorerDocumentRowPlace>
        </DocumentFindInitialQueryProvider>
      </DocumentFindHeaderSlotProvider>
    </div>
  );
}

function useExplorerDocumentDetailModel(params: ExplorerDocumentDetailProps) {
  const { selectedDocument } = params;
  const selectedDocumentKind = getDocumentSummaryKind(selectedDocument);
  const selectedDocumentTitle = getViewerRelativeContactDocumentLabel({
    currentSigningFingerprint: params.currentSigningFingerprint,
    currentSelfContactLocalId: params.currentSelfContactLocalId,
    currentUserId: params.currentUserId,
    documentKind: selectedDocumentKind,
    fallbackLabel: selectedDocument.title,
    localId: selectedDocument.id,
  });
  const selectedDocumentContainer = selectedDocument.containerId
    ? params.nodes.find((n) => n.id === selectedDocument.containerId)
    : null;
  const { loaded: syncStateLoaded, syncState: selectedDocumentSyncState } =
    useSelectedDocumentSyncState({
      documentListRevision: params.documentListRevision,
      documentQueries: params.documentQueries,
      logError: params.logError,
      selectedDocument,
    });
  const isDetachedOrganization = useIsDetachedOrphanedDocument({
    accessibleOrganizationIds: params.accessibleOrganizationIds,
    currentOrganizationId: params.currentOrganizationId,
    documentListRevision: params.documentListRevision,
    documentQueries: params.documentQueries,
    selectedDocument,
  });
  const banner = buildDocumentAttentionBanner({
    bannerControls: params.bannerControls,
    inTrash: params.inTrash ?? false,
    isDetachedOrganization,
    nodes: params.nodes,
    selectedDocument,
    syncState: selectedDocumentSyncState,
  });
  const effectiveReadOnly = params.readOnly || (banner?.readOnly ?? false);
  const editStateReady =
    syncStateLoaded || selectedDocument.documentId === null;
  const effectiveInitialEditing =
    !effectiveReadOnly && params.initialEditing && editStateReady;
  useConsumeInitialDocumentEditing({
    initialEditing: params.initialEditing,
    localId: selectedDocument.id,
    onInitialEditingConsumed: params.onInitialEditingConsumed,
    ready: editStateReady,
  });
  return {
    banner,
    effectiveInitialEditing,
    effectiveReadOnly,
    selectedDocumentContainer,
    selectedDocumentKind,
    selectedDocumentSyncState,
    selectedDocumentTitle,
  };
}

export function ExplorerDocumentDetail(params: ExplorerDocumentDetailProps) {
  const {
    banner,
    effectiveInitialEditing,
    effectiveReadOnly,
    selectedDocumentContainer,
    selectedDocumentKind,
    selectedDocumentSyncState,
    selectedDocumentTitle,
  } = useExplorerDocumentDetailModel(params);
  const [findSlot, setFindSlot] = useState<HTMLDivElement | null>(null);

  return (
    <MiniAppPanel
      className="explorer-detail explorer-detail--note"
      key={params.selectedDocument.id}
    >
      <ExplorerDocumentHeader
        containerName={selectedDocumentContainer?.name ?? null}
        document={{
          containerId: params.selectedDocument.containerId,
          localId: params.selectedDocument.id,
        }}
        documentKind={selectedDocumentKind}
        findSlotRef={setFindSlot}
        online={params.online}
        onOpenMenu={params.onOpenMenu}
        showHeaderSyncIndicator={params.showHeaderSyncIndicator}
        syncState={selectedDocumentSyncState}
        title={selectedDocumentTitle}
      />
      {params.refreshError ? (
        <MiniAppStatus as="span" tone="error">
          {params.refreshError}
        </MiniAppStatus>
      ) : null}
      <DocumentSecurityIncidentBanner document={params.selectedDocument} />
      <DocumentAttentionBannerView
        banner={banner}
        controls={params.bannerControls}
        documentId={params.selectedDocument.id}
        documentName={selectedDocumentTitle}
        heldPlace={selectedDocumentSyncState.heldPlace}
        nodes={params.nodes}
        refusedMove={selectedDocumentSyncState.refusedMove}
      />
      <ExplorerDocumentBody
        document={params.selectedDocument}
        findSlot={findSlot}
        initialEditing={effectiveInitialEditing}
        initialFindQuery={params.initialFindQuery ?? null}
        readOnly={effectiveReadOnly}
      />
    </MiniAppPanel>
  );
}
