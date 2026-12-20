import type {
  ContainerDocumentQueries,
  DocumentSummary,
} from "@tearleads/client-sdk";
import { listEngineLocalOrganizations } from "@tearleads/client-sdk/engine-workflows";
import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import {
  type RuntimeSnapshot,
  useTearleads,
} from "../../../providers/sdk/TearleadsProvider";
import { useExplorerBlobInfoLoader } from "../../../stores/explorer/blobInfo";
import { useExplorerContainerInfoLoader } from "../../../stores/explorer/containerInfo";
import {
  useExplorerDocumentAttributionRangesLoader,
  useExplorerDocumentInfoLoader,
} from "../../../stores/explorer/documentInfo";
import { useExplorerDocumentLinks } from "../../../stores/explorer/documentRuntime";
import type { ExplorerRouteDocumentSummaryResult } from "../../../stores/explorer/useExplorerDocumentSummaryState";
import {
  type ExplorerDroppedFileImportLabels,
  type ImportExplorerDroppedFiles,
  useExplorerDroppedFileImport,
} from "../../../stores/explorer/useExplorerDroppedFileImport";
import { useSetExplorerDocumentIcon } from "../../../stores/explorer/useSetExplorerDocumentIcon";
import { useBlobOrganizationNames } from "../../shared/blob-pick/blob-list/useBlobOrganizationNames";
import { useOrganizationNames } from "../../shared/organizations/useOrganizationNames";
import { useExplorerContextMenu } from "../context-menu/ExplorerContextMenu";
import { useExplorerDocumentVersionCopy } from "../detail/history/useExplorerDocumentVersionCopy";
import { useExplorerRecoveryDocumentActions } from "../detail/recovery/useExplorerRecoveryDocumentActions";
import {
  EXPLORER_LABELS,
  getExplorerDroppedFileImportFailureLog,
  getExplorerDroppedFileTooLargeError,
} from "../labels";
import {
  canUploadToContainerIdByRules,
  type ExplorerContainerRulesContext,
} from "../model/containerRules";
import type { ExplorerFolderState } from "../shared/ExplorerFolderStatus";
import { useExplorerSidebarPanel } from "../sidebar/ExplorerTree";
import type { ExplorerTreeEntry } from "../sidebar/explorerTreeModel";
import type { ExplorerModelExplorer } from "./explorerModelTypes";
import type { ExplorerPanelState } from "./explorerPanelStateTypes";
import {
  useExplorerContainerTrashActions,
  useExplorerDocumentTrashActions,
  useExplorerSelectionFollowUp,
} from "./useExplorerContainerTrashActions";
import { useExplorerDocumentModalState } from "./useExplorerDocumentModalState";
import { useExplorerRoute } from "./useExplorerRoute";
import type { ExplorerSelectionState } from "./useExplorerSelection";
import { useExplorerUploadManager } from "./useExplorerUploadManager";
import { useInitialDocumentEditing } from "./useInitialDocumentEditing";
import { useInlineDocumentAction } from "./useInlineDocumentAction";
import {
  useSelectDocumentProjection,
  useSelectedDocumentStructuralState,
} from "./useSelectedDocumentStructuralState";

const explorerDroppedFileImportLabels: ExplorerDroppedFileImportLabels = {
  fileImportStoreNotReady: EXPLORER_LABELS.fileImportStoreNotReady,
  getFileImportFailureLog: getExplorerDroppedFileImportFailureLog,
  getFileTooLargeError: getExplorerDroppedFileTooLargeError,
};

// biome-ignore lint/complexity/noExcessiveLinesPerFunction: The panel hook coordinates sidebar, document, modal, and context-menu state.
export function useExplorerPanelState(params: {
  folderState: ExplorerFolderState;
  appData: RuntimeSnapshot;
  documentQueries: ContainerDocumentQueries;
  explorer: ExplorerModelExplorer;
  linkedContainerIdsByDocumentId: ReadonlyMap<string, ReadonlyArray<string>>;
  bumpDocumentListRevision: () => void;
  loadDocumentSummary: (
    localId: string,
    sourceContainerId?: string,
  ) => Promise<DocumentSummary | null>;
  loadOrphanedDocumentSummary: (
    localId: string,
  ) => Promise<DocumentSummary | null>;
  loadRouteDocumentSummary: (
    localId: string,
    routeContainerId: string,
  ) => Promise<ExplorerRouteDocumentSummaryResult>;
  mergeDocumentSummary: (nextDocument: DocumentSummary) => void;
  documentSummaries: ReadonlyArray<DocumentSummary>;
  onDocumentLinksChanged: (changedContainerIds: Iterable<string>) => void;
  canShareWithPeer: boolean;
  peerUserId: string | null;
  primaryOrganizationId: string | null;
  recoveryCount: number;
  rulesContext: ExplorerContainerRulesContext;
  selection: ExplorerSelectionState;
  setLinkedContainerIdsForDocument: (
    documentId: string,
    linkedContainerIds: ReadonlyArray<string>,
  ) => void;
  setSidebar: (sidebar: ReactNode | null) => void;
  treeEntries: ReadonlyArray<ExplorerTreeEntry>;
}): ExplorerPanelState {
  const {
    appData,
    documentQueries,
    explorer,
    linkedContainerIdsByDocumentId,
    bumpDocumentListRevision,
    loadDocumentSummary,
    loadOrphanedDocumentSummary,
    loadRouteDocumentSummary,
    mergeDocumentSummary,
    documentSummaries,
    onDocumentLinksChanged,
    canShareWithPeer,
    peerUserId,
    primaryOrganizationId,
    recoveryCount,
    rulesContext,
    selection,
    setLinkedContainerIdsForDocument,
    setSidebar,
    treeEntries,
  } = params;
  const explorerDocumentLinks = useExplorerDocumentLinks();
  const loadContainerInfo = useExplorerContainerInfoLoader({
    appData,
    nodes: explorer.nodes,
  });
  const loadBlobInfo = useExplorerBlobInfoLoader({ appData });
  const loadDocumentInfo = useExplorerDocumentInfoLoader({
    appData,
    documentContainerId: selection.selectedDocument?.containerId,
    documentId: selection.selectedDocument?.documentId,
    documentKind: selection.selectedDocument?.documentKind,
    documentLocalId: selection.selectedDocument?.id,
    documentUpdatedAt: selection.selectedDocument?.updatedAt,
  });
  const loadDocumentAttributionRanges =
    useExplorerDocumentAttributionRangesLoader();
  const routeState = useExplorerRoute({
    knownNodes: explorer.knownNodes,
    ready:
      explorer.ready &&
      params.folderState !== "loading" &&
      params.folderState !== "syncing",
    loadDocumentSummary: loadRouteDocumentSummary,
    logError: appData.util.logError,
    nodes: explorer.nodes,
    selectDocument: selection.selectDocument,
    setSelectedId: selection.setSelectedId,
  });
  const beginSelectionFollowUp = useExplorerSelectionFollowUp({
    route: routeState.route,
    selectedId: selection.selectedId,
    selectExplorerItem: routeState.selectExplorerItem,
  });
  const loadActiveRouteDocumentSummary = useCallback(
    (localId: string) => {
      const route = routeState.route;
      if (
        route.view !== "document-selection" &&
        route.view !== "document-info" &&
        route.view !== "document-history"
      ) {
        return loadDocumentSummary(localId);
      }

      return loadRouteDocumentSummary(localId, route.containerId).then(
        (result) =>
          result.status === "loaded" ? result.documentSummary : null,
      );
    },
    [loadDocumentSummary, loadRouteDocumentSummary, routeState.route],
  );
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  // Bind + memoize the loader so the resolver hook can depend on a stable
  // reference (a fresh inline closure each render would re-fire its effect).
  const listLocalOrganizations = useCallback(
    () =>
      engineClient
        ? listEngineLocalOrganizations(engineClient)
        : tearleads.organizations.listLocalOrganizations(),
    [engineClient, tearleads],
  );
  // The primary organization's roots carry no heading, so its name is not
  // resolved; until it is known, no heading renders either.
  const sidebarOrganizationNamesById = useOrganizationNames({
    excludedOrganizationId: primaryOrganizationId,
    listLocalOrganizations,
    nodes: explorer.nodes,
    ready: explorer.ready && primaryOrganizationId !== null,
  });
  const localOrganizationNamesById = useBlobOrganizationNames({
    listLocalOrganizations,
    ready: explorer.ready,
    scope: appData.state.domainScope,
  });
  const organizationNamesById = useMemo(
    () =>
      new Map([...localOrganizationNamesById, ...sidebarOrganizationNamesById]),
    [localOrganizationNamesById, sidebarOrganizationNamesById],
  );
  const selectedNoteStructuralState = useSelectedDocumentStructuralState({
    appData: explorerDocumentLinks,
    expandNode: selection.expandNode,
    linkedContainerIdsByDocumentId,
    loadDocumentSummary,
    loadOrphanedDocumentSummary,
    mergeDocumentSummary,
    nodes: explorer.nodes,
    documentSummaries,
    onDocumentLinksChanged,
    rulesContext,
    setLinkedContainerIdsForDocument,
    selectedDocument: selection.selectedDocument,
  });
  const selectDocument = useCallback(
    (
      documentId: string,
      containerId: string,
      options: { replace?: boolean | undefined } = {},
    ) => {
      routeState.selectExplorerDocument(documentId, containerId, options);
    },
    [routeState.selectExplorerDocument],
  );
  const selectDocumentProjection = useSelectDocumentProjection({
    activateLinkedDocument: selectedNoteStructuralState.activateLinkedDocument,
    loadDocumentSummary,
    logError: appData.util.logError,
    selectDocument,
    setSelectedId: routeState.selectExplorerItem,
  });
  const contextMenuState = useExplorerContextMenu(
    explorer.nodes,
    routeState.selectExplorerItem,
    rulesContext,
    explorer.trashContainerId,
    explorer.trashSystemSlot,
  );
  useExplorerSidebarPanel({
    activeContainerId: selection.activeContainerId,
    collapsedIds: selection.collapsedIds,
    handleContainerContextMenu: contextMenuState.handleContainerContextMenu,
    organizationNamesById: sidebarOrganizationNamesById,
    primaryOrganizationId,
    recoveryCount,
    folderState: params.folderState,
    selectedId: selection.selectedId,
    setSelectedId: routeState.selectExplorerItem,
    setSidebar,
    toggleCollapsed: selection.toggleCollapsed,
    treeEntries,
  });
  const backgroundErrorRef = useRef<(message: string | null) => void>(
    () => undefined,
  );
  const reportBackgroundError = useCallback(
    (message: string | null) => backgroundErrorRef.current(message),
    [],
  );
  const { moveContainerToTrash, purgeRun, startContainerPurge } =
    useExplorerContainerTrashActions({
      appData,
      beginSelectionFollowUp,
      explorer,
      onSettled: bumpDocumentListRevision,
      reportBackgroundError,
    });
  const recoveryActions = useExplorerRecoveryDocumentActions({
    bumpDocumentListRevision,
    cancelContainerMove: explorer.cancelContainerMove,
    discardBlockedContainerCreate: explorer.discardBlockedContainerCreate,
    documentLinks: explorerDocumentLinks,
    documentQueries,
    domainScope: appData.state.domainScope,
    expandNode: selection.expandNode,
    logError: appData.util.logError,
    mergeDocumentSummary,
    nodes: explorer.nodes,
    onDocumentLinksChanged,
    reportBackgroundError,
    selectedDocumentId: selection.selectedDocument?.id ?? null,
    selectExplorerDocument: routeState.selectExplorerDocument,
    selectExplorerItem: routeState.selectExplorerItem,
    setLinkedContainerIdsForDocument,
  });
  const modalState = useExplorerDocumentModalState({
    copyDocument: recoveryActions.copyDocument,
    discardLocalDocument: recoveryActions.discardLocalDocument,
    explorer,
    linkDocument: selectedNoteStructuralState.linkDocument,
    logError: appData.util.logError,
    moveDocument: selectedNoteStructuralState.moveDocument,
    documentSummaries,
    linkedContainerIdsByDocumentId,
    online: appData.state.online,
    canShareWithPeer,
    peerUserId,
    rulesContext,
    setSelectedId: routeState.selectExplorerItem,
    selectionExpandNode: selection.expandNode,
    shareWithUser: explorer.shareWithUser,
    startContainerPurge,
    startEmptyTrash: purgeRun.startEmptyTrash,
  });
  useEffect(() => {
    backgroundErrorRef.current = modalState.setBackgroundActionError;
  }, [modalState.setBackgroundActionError]);
  const initialDocumentEditing = useInitialDocumentEditing();
  const selectedDocumentStartsInEditMode =
    initialDocumentEditing.documentStartsInEditMode(
      selection.selectedDocument?.id,
    );
  const openInlineDocument = useInlineDocumentAction({
    expandNode: selection.expandNode,
    mergeDocumentSummary,
    onCreateDocument: initialDocumentEditing.trackCreatedDocument,
    setSelectedId: routeState.selectCreatedExplorerItem,
  });
  const importDroppedFilesUnguarded = useExplorerDroppedFileImport({
    appData: explorerDocumentLinks,
    documentQueries,
    labels: explorerDroppedFileImportLabels,
    logError: appData.util.logError,
    mergeDocumentSummary,
  });
  // Enforce the container upload rule on every import path. The context menu
  // already hides "Upload" for protected folders, but drag-and-drop targets the
  // container directly, so the rule has to hold here too — otherwise a drop
  // would bypass the protection and land files in e.g. the Trash. Throwing
  // surfaces the reason in the drop target's import status.
  const importDroppedFiles = useCallback<ImportExplorerDroppedFiles>(
    (containerId, files, options) => {
      if (
        !canUploadToContainerIdByRules(
          rulesContext,
          explorer.nodes,
          containerId,
        )
      ) {
        return Promise.reject(
          new Error(EXPLORER_LABELS.fileImportBlockedByContainer),
        );
      }

      return importDroppedFilesUnguarded(containerId, files, options);
    },
    [explorer.nodes, importDroppedFilesUnguarded, rulesContext],
  );
  const uploadManager = useExplorerUploadManager({
    documentQueries,
    domainScope: appData.state.domainScope,
    importDroppedFiles,
  });
  const documentVersionCopy = useExplorerDocumentVersionCopy({
    appData: explorerDocumentLinks,
    domainScope: appData.state.domainScope,
    loadDocumentSummary: documentQueries.loadDocumentSummary,
    mergeDocumentSummary,
    nodes: explorer.nodes,
    rulesContext,
    selectExplorerDocument: routeState.selectExplorerDocument,
  });
  const setDocumentIcon = useSetExplorerDocumentIcon({
    bumpDocumentListRevision,
    dbReady: appData.infra.dbStatus === "ready",
    documentLinks: explorerDocumentLinks,
    documentQueries,
    domainScope: appData.state.domainScope,
    mergeDocumentSummary,
  });
  const { deleteDocument, purgeDocument } = useExplorerDocumentTrashActions({
    appData,
    beginSelectionFollowUp,
    bumpDocumentListRevision,
    explorer,
    moveDocument: selectedNoteStructuralState.moveDocument,
    onDocumentLinksChanged,
    purgeDocument: selectedNoteStructuralState.purgeDocument,
    reportBackgroundError,
  });
  return {
    activateLinkedContainer: selectedNoteStructuralState.activateLinkedDocument,
    canMutateDocumentLinks: explorerDocumentLinks.canMutateDocumentLinks,
    contextMenuState,
    deleteDocument,
    documentVersionCopy,
    uploadManager,
    loadBlobInfo,
    loadContainerInfo,
    loadDocumentAttributionRanges,
    loadDocumentInfo,
    loadDocumentSummary: loadActiveRouteDocumentSummary,
    modalState,
    moveContainerToTrash,
    purgeRun,
    openInlineDocument,
    consumeInitialDocumentEditing:
      initialDocumentEditing.consumeInitialDocumentEditing,
    markDocumentStartsInEditMode:
      initialDocumentEditing.markDocumentStartsInEditMode,
    purgeDocument,
    organizationNamesById,
    recoveryActions,
    routeState,
    selectDocumentProjection,
    selectedDocumentLinkedContainerIds:
      selectedNoteStructuralState.selectedDocumentLinkedContainerIds,
    selectedDocumentStartsInEditMode,
    selectedDocumentLinkTargetOptions:
      selectedNoteStructuralState.selectedDocumentLinkTargetOptions,
    selectedDocumentMoveTargetOptions:
      selectedNoteStructuralState.selectedDocumentMoveTargetOptions,
    setDocumentIcon,
    unlinkDocument: selectedNoteStructuralState.unlinkDocument,
  };
}
