import {
  type ContainerDocumentLinks,
  type ContainerDocumentQueries,
  type ContainerNode,
  type DocumentSummary,
  type DomainScope,
  discardRegisteredDocumentLocalState,
  requestAllDomainSyncLanes,
  requestContainerContentsDocumentPriming,
} from "@tearleads/client-sdk";
import { useCallback, useMemo } from "react";
import { useAppNavigationActions } from "../../../../navigation/AppNavigationProvider";
import {
  EXPLORER_ORPHANED_DOCUMENTS_ID,
  isExplorerOrphanedDocumentsId,
} from "../../../../stores/explorer/orphanedDocuments";
import { EXPLORER_LABELS } from "../../labels";
import { canWriteContainerNode } from "../../model/containerRules";

export interface ExplorerRecoveryActions {
  readonly cancelContainerMove: (containerId: string) => Promise<boolean>;
  readonly cancelDocumentMove: (localId: string) => Promise<boolean>;
  readonly copyDocument: (
    sourceLocalId: string,
    targetContainerId: string,
  ) => Promise<{
    readonly skippedAttachmentNames: ReadonlyArray<string>;
    readonly summary: DocumentSummary;
  } | null>;
  readonly discardBlockedContainerCreate: (
    containerId: string,
  ) => Promise<boolean>;
  readonly discardDocumentEdits: (
    localId: string,
    remoteId: string,
  ) => Promise<boolean>;
  readonly discardLocalDocument: (
    localId: string,
    expectedKind?: "local-edits" | "local-copy",
  ) => Promise<boolean>;
  readonly openBillingSettings: () => void;
  readonly openRecovery: () => void;
  readonly openTwoFactorSettings: () => void;
  readonly retryDocumentSync: (localId: string) => Promise<void>;
}

interface ExplorerRecoveryDocumentActionsParams {
  bumpDocumentListRevision: () => void;
  cancelContainerMove?: ((containerId: string) => Promise<boolean>) | undefined;
  discardBlockedContainerCreate?:
    | ((containerId: string) => Promise<boolean>)
    | undefined;
  documentLinks: ContainerDocumentLinks;
  documentQueries: ContainerDocumentQueries;
  domainScope: DomainScope;
  expandNode: (nodeId: string) => void;
  logError: (message: string | Error, cause?: unknown) => void;
  mergeDocumentSummary: (summary: DocumentSummary) => void;
  nodes: ReadonlyArray<ContainerNode>;
  onDocumentLinksChanged: (changedContainerIds: Iterable<string>) => void;
  reportBackgroundError: (message: string | null) => void;
  selectedDocumentId: string | null;
  selectExplorerDocument: (localId: string, containerId: string) => void;
  selectExplorerItem: (id: string | null) => void;
  setLinkedContainerIdsForDocument: (
    documentId: string,
    linkedContainerIds: ReadonlyArray<string>,
  ) => void;
}

async function discardLocalDocumentByState(params: {
  documentLinks: ContainerDocumentLinks;
  domainScope: DomainScope;
  expectedKind?: "local-edits" | "local-copy" | undefined;
  localId: string;
  summary: DocumentSummary | null;
}): Promise<boolean> {
  const { documentLinks, domainScope, expectedKind, localId, summary } = params;
  const isRegisteredPlaced =
    summary !== null &&
    summary.documentId !== null &&
    summary.containerId !== null;
  if (expectedKind === "local-edits" && !isRegisteredPlaced) return false;
  if (expectedKind === "local-copy" && isRegisteredPlaced) return false;

  if (!summary || summary.documentId === null) {
    return documentLinks.discardLocalOnlyDocument(localId);
  }
  if (summary.containerId === null) {
    return documentLinks.discardOrphanedDocument(localId);
  }
  const discarded = await discardRegisteredDocumentLocalState(
    domainScope,
    localId,
    summary.documentId,
  );
  if (discarded) requestContainerContentsDocumentPriming(domainScope);
  return discarded;
}

function shouldAllowCrossOrganizationCopy(params: {
  nodes: ReadonlyArray<ContainerNode>;
  sourceSummary: DocumentSummary | null;
}): boolean {
  const { nodes, sourceSummary } = params;
  if (!sourceSummary || sourceSummary.containerId === null) return true;
  const sourceContainer = nodes.find(
    (node) => node.id === sourceSummary.containerId,
  );
  if (!sourceContainer) return true;
  return !nodes.some(
    (node) =>
      node.organizationId === sourceContainer.organizationId &&
      !isExplorerOrphanedDocumentsId(node.id) &&
      canWriteContainerNode(node),
  );
}

function useDocumentCopyAction(params: ExplorerRecoveryDocumentActionsParams) {
  const {
    bumpDocumentListRevision,
    documentLinks,
    documentQueries,
    expandNode,
    logError,
    mergeDocumentSummary,
    nodes,
    onDocumentLinksChanged,
    selectExplorerDocument,
  } = params;
  return useCallback<ExplorerRecoveryActions["copyDocument"]>(
    async (sourceLocalId, targetContainerId) => {
      try {
        const sourceSummary =
          await documentQueries.loadDocumentSummary(sourceLocalId);
        const allowCrossOrganizationCopy = shouldAllowCrossOrganizationCopy({
          nodes,
          sourceSummary,
        });
        const result = await documentLinks.copyDocumentToContainer({
          allowCrossOrganizationCopy,
          sourceLocalId,
          targetContainerId,
        });
        if (!result) return null;
        mergeDocumentSummary(result.summary);
        bumpDocumentListRevision();
        onDocumentLinksChanged([targetContainerId]);
        expandNode(targetContainerId);
        selectExplorerDocument(result.summary.id, targetContainerId);
        return {
          skippedAttachmentNames: result.skippedAttachmentNames,
          summary: result.summary,
        };
      } catch (error) {
        logError("Failed to copy explorer document", error);
        return null;
      }
    },
    [
      bumpDocumentListRevision,
      documentLinks,
      documentQueries,
      expandNode,
      logError,
      mergeDocumentSummary,
      nodes,
      onDocumentLinksChanged,
      selectExplorerDocument,
    ],
  );
}

function useDocumentDiscardActions(
  params: ExplorerRecoveryDocumentActionsParams,
) {
  const {
    bumpDocumentListRevision,
    documentLinks,
    documentQueries,
    domainScope,
    logError,
    onDocumentLinksChanged,
    reportBackgroundError,
    selectedDocumentId,
    selectExplorerItem,
  } = params;

  const discardLocalDocument = useCallback<
    ExplorerRecoveryActions["discardLocalDocument"]
  >(
    async (localId, expectedKind) => {
      try {
        const summary = await documentQueries.loadDocumentSummary(localId);
        const discarded = await discardLocalDocumentByState({
          documentLinks,
          domainScope,
          expectedKind,
          localId,
          summary,
        });
        if (!discarded) {
          reportBackgroundError(EXPLORER_LABELS.writeQueueDiscardRefusedStatus);
          return false;
        }
        bumpDocumentListRevision();
        if (summary?.containerId) onDocumentLinksChanged([summary.containerId]);
        requestAllDomainSyncLanes(domainScope);
        if (selectedDocumentId === localId) {
          selectExplorerItem(
            summary?.containerId ?? EXPLORER_ORPHANED_DOCUMENTS_ID,
          );
        }
        return true;
      } catch (error) {
        logError("Failed to discard local explorer document", error);
        reportBackgroundError(EXPLORER_LABELS.writeQueueDiscardFailedStatus);
        return false;
      }
    },
    [
      bumpDocumentListRevision,
      documentLinks,
      documentQueries,
      domainScope,
      logError,
      onDocumentLinksChanged,
      reportBackgroundError,
      selectedDocumentId,
      selectExplorerItem,
    ],
  );

  const discardDocumentEdits = useCallback<
    ExplorerRecoveryActions["discardDocumentEdits"]
  >(
    async (localId, remoteId) => {
      try {
        const discarded = await discardRegisteredDocumentLocalState(
          domainScope,
          localId,
          remoteId,
        );
        if (discarded) {
          requestContainerContentsDocumentPriming(domainScope);
          bumpDocumentListRevision();
        } else {
          reportBackgroundError(EXPLORER_LABELS.writeQueueDiscardRefusedStatus);
        }
        requestAllDomainSyncLanes(domainScope);
        return discarded;
      } catch (error) {
        logError("Failed to discard document local edits", error);
        reportBackgroundError(EXPLORER_LABELS.writeQueueDiscardFailedStatus);
        return false;
      }
    },
    [bumpDocumentListRevision, domainScope, logError, reportBackgroundError],
  );

  return { discardDocumentEdits, discardLocalDocument };
}

function useMoveCancelActions(params: ExplorerRecoveryDocumentActionsParams) {
  const {
    bumpDocumentListRevision,
    cancelContainerMove: storeCancelContainerMove,
    documentLinks,
    domainScope,
    logError,
    mergeDocumentSummary,
    onDocumentLinksChanged,
    reportBackgroundError,
    setLinkedContainerIdsForDocument,
  } = params;

  const cancelDocumentMove = useCallback<
    ExplorerRecoveryActions["cancelDocumentMove"]
  >(
    async (localId) => {
      try {
        const result = await documentLinks.cancelDocumentMove({
          localId,
          mergeDocumentSummary,
          setLinkedContainerIdsForDocument,
        });
        if (!result.cancelled) {
          reportBackgroundError(
            EXPLORER_LABELS.writeQueueCancelMoveFailedStatus,
          );
          return false;
        }
        bumpDocumentListRevision();
        if (result.restoredContainerId) {
          onDocumentLinksChanged([result.restoredContainerId]);
        }
        requestAllDomainSyncLanes(domainScope);
        return true;
      } catch (error) {
        logError("Failed to cancel document move", error);
        reportBackgroundError(EXPLORER_LABELS.writeQueueCancelMoveFailedStatus);
        return false;
      }
    },
    [
      bumpDocumentListRevision,
      documentLinks,
      domainScope,
      logError,
      mergeDocumentSummary,
      onDocumentLinksChanged,
      reportBackgroundError,
      setLinkedContainerIdsForDocument,
    ],
  );

  const cancelContainerMove = useCallback<
    ExplorerRecoveryActions["cancelContainerMove"]
  >(
    async (containerId) => {
      if (!storeCancelContainerMove) {
        reportBackgroundError(EXPLORER_LABELS.writeQueueCancelMoveFailedStatus);
        return false;
      }
      try {
        const cancelled = await storeCancelContainerMove(containerId);
        if (!cancelled) {
          reportBackgroundError(
            EXPLORER_LABELS.writeQueueCancelMoveFailedStatus,
          );
        } else {
          bumpDocumentListRevision();
          requestAllDomainSyncLanes(domainScope);
        }
        return cancelled;
      } catch (error) {
        logError("Failed to cancel container move", error);
        reportBackgroundError(EXPLORER_LABELS.writeQueueCancelMoveFailedStatus);
        return false;
      }
    },
    [
      bumpDocumentListRevision,
      domainScope,
      logError,
      reportBackgroundError,
      storeCancelContainerMove,
    ],
  );

  return { cancelContainerMove, cancelDocumentMove };
}

function useDiscardBlockedContainerCreateAction(
  params: ExplorerRecoveryDocumentActionsParams,
) {
  const {
    bumpDocumentListRevision,
    discardBlockedContainerCreate: storeDiscardBlockedContainerCreate,
    domainScope,
    logError,
    reportBackgroundError,
  } = params;
  return useCallback<ExplorerRecoveryActions["discardBlockedContainerCreate"]>(
    async (containerId) => {
      if (!storeDiscardBlockedContainerCreate) {
        reportBackgroundError(EXPLORER_LABELS.writeQueueDiscardFailedStatus);
        return false;
      }
      try {
        const discarded = await storeDiscardBlockedContainerCreate(containerId);
        if (discarded) {
          bumpDocumentListRevision();
          requestAllDomainSyncLanes(domainScope);
        } else {
          reportBackgroundError(EXPLORER_LABELS.writeQueueDiscardRefusedStatus);
        }
        return discarded;
      } catch (error) {
        logError("Failed to discard blocked folder create", error);
        reportBackgroundError(EXPLORER_LABELS.writeQueueDiscardFailedStatus);
        return false;
      }
    },
    [
      bumpDocumentListRevision,
      domainScope,
      logError,
      reportBackgroundError,
      storeDiscardBlockedContainerCreate,
    ],
  );
}

export function useExplorerRecoveryDocumentActions(
  params: ExplorerRecoveryDocumentActionsParams,
): ExplorerRecoveryActions {
  const { openMiniApp } = useAppNavigationActions();
  const {
    bumpDocumentListRevision,
    documentQueries,
    domainScope,
    logError,
    reportBackgroundError,
    selectExplorerItem,
  } = params;
  const copyDocument = useDocumentCopyAction(params);
  const discardActions = useDocumentDiscardActions(params);
  const moveActions = useMoveCancelActions(params);
  const discardBlockedContainerCreate =
    useDiscardBlockedContainerCreateAction(params);

  const retryDocumentSync = useCallback<
    ExplorerRecoveryActions["retryDocumentSync"]
  >(
    async (localId) => {
      try {
        await documentQueries.retryPendingWriteItem({
          localId,
          namespace: null,
          objectKind: "document",
        });
      } catch (error) {
        logError("Failed to retry document sync", error);
        reportBackgroundError(EXPLORER_LABELS.writeQueueRetryFailedStatus);
      } finally {
        requestAllDomainSyncLanes(domainScope);
        requestContainerContentsDocumentPriming(domainScope);
        bumpDocumentListRevision();
      }
    },
    [
      bumpDocumentListRevision,
      documentQueries,
      domainScope,
      logError,
      reportBackgroundError,
    ],
  );

  const openTwoFactorSettings = useCallback(() => {
    openMiniApp({ appId: "identity-manager", pathSegments: ["two-factor"] });
  }, [openMiniApp]);

  const openBillingSettings = useCallback(() => {
    openMiniApp({ appId: "org-manager", pathSegments: ["billing"] });
  }, [openMiniApp]);

  const openRecovery = useCallback(() => {
    selectExplorerItem(EXPLORER_ORPHANED_DOCUMENTS_ID);
  }, [selectExplorerItem]);

  return useMemo(
    () => ({
      ...discardActions,
      ...moveActions,
      copyDocument,
      discardBlockedContainerCreate,
      openBillingSettings,
      openRecovery,
      openTwoFactorSettings,
      retryDocumentSync,
    }),
    [
      copyDocument,
      discardActions,
      discardBlockedContainerCreate,
      moveActions,
      openBillingSettings,
      openRecovery,
      openTwoFactorSettings,
      retryDocumentSync,
    ],
  );
}
