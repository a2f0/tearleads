import { listEngineLocalOrganizations } from "@tearleads/client-sdk/engine-workflows";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { useExplorerBlobInfoLoader } from "../../../stores/explorer/blobInfo";
import { useExplorerContainerInfoLoader } from "../../../stores/explorer/containerInfo";
import { useExplorerDocumentInfoLoader } from "../../../stores/explorer/documentInfo";
import { useExplorerDocumentLinks } from "../../../stores/explorer/documentRuntime";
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
import { canUploadToContainerIdByRules } from "../model/containerRules";
import { useExplorerSidebarPanel } from "../sidebar/ExplorerTree";
import type {
  ExplorerPanelState,
  ExplorerPanelStateParams,
} from "./explorerPanelStateTypes";
import {
  useExplorerContainerTrashActions,
  useExplorerDocumentTrashActions,
  useExplorerSelectionFollowUp,
} from "./useExplorerContainerTrashActions";
import { useExplorerDocumentModalState } from "./useExplorerDocumentModalState";
import { type ExplorerRouteState, useExplorerRoute } from "./useExplorerRoute";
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

function useExplorerRouteAndInfoState(params: ExplorerPanelStateParams) {
  const {
    appData,
    explorer,
    folderState,
    loadDocumentSummary,
    loadRouteDocumentSummary,
    selection,
  } = params;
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
  const routeState = useExplorerRoute({
    knownNodes: explorer.knownNodes,
    ready:
      explorer.ready && folderState !== "loading" && folderState !== "syncing",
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

  return {
    beginSelectionFollowUp,
    loadActiveRouteDocumentSummary,
    loadBlobInfo,
    loadContainerInfo,
    loadDocumentInfo,
    routeState,
  };
}

function useExplorerOrganizationNamesState(params: ExplorerPanelStateParams) {
  const { appData, explorer, primaryOrganizationId } = params;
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

  return { organizationNamesById, sidebarOrganizationNamesById };
}

function useExplorerDroppedFileUploadManager(input: {
  explorerDocumentLinks: ReturnType<typeof useExplorerDocumentLinks>;
  params: ExplorerPanelStateParams;
}) {
  const { explorerDocumentLinks, params } = input;
  const importDroppedFilesUnguarded = useExplorerDroppedFileImport({
    appData: explorerDocumentLinks,
    documentQueries: params.documentQueries,
    labels: explorerDroppedFileImportLabels,
    logError: params.appData.util.logError,
    mergeDocumentSummary: params.mergeDocumentSummary,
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
          params.rulesContext,
          params.explorer.nodes,
          containerId,
        )
      ) {
        return Promise.reject(
          new Error(EXPLORER_LABELS.fileImportBlockedByContainer),
        );
      }

      return importDroppedFilesUnguarded(containerId, files, options);
    },
    [params.explorer.nodes, importDroppedFilesUnguarded, params.rulesContext],
  );
  return useExplorerUploadManager({
    documentQueries: params.documentQueries,
    domainScope: params.appData.state.domainScope,
    importDroppedFiles,
  });
}

interface ExplorerPanelActionDeps {
  beginSelectionFollowUp: ReturnType<typeof useExplorerSelectionFollowUp>;
  explorerDocumentLinks: ReturnType<typeof useExplorerDocumentLinks>;
  params: ExplorerPanelStateParams;
  routeState: ExplorerRouteState;
  selectedNoteStructuralState: ReturnType<
    typeof useSelectedDocumentStructuralState
  >;
}

function useExplorerUploadAndDocumentActions(
  input: ExplorerPanelActionDeps & {
    reportBackgroundError: (message: string | null) => void;
  },
) {
  const {
    beginSelectionFollowUp,
    explorerDocumentLinks,
    params,
    reportBackgroundError,
    routeState,
    selectedNoteStructuralState,
  } = input;
  const initialDocumentEditing = useInitialDocumentEditing();
  const selectedDocumentStartsInEditMode =
    initialDocumentEditing.documentStartsInEditMode(
      params.selection.selectedDocument?.id,
    );
  const openInlineDocument = useInlineDocumentAction({
    expandNode: params.selection.expandNode,
    mergeDocumentSummary: params.mergeDocumentSummary,
    onCreateDocument: initialDocumentEditing.trackCreatedDocument,
    setSelectedId: routeState.selectCreatedExplorerItem,
  });
  const uploadManager = useExplorerDroppedFileUploadManager({
    explorerDocumentLinks,
    params,
  });
  const documentVersionCopy = useExplorerDocumentVersionCopy({
    appData: explorerDocumentLinks,
    domainScope: params.appData.state.domainScope,
    loadDocumentSummary: params.documentQueries.loadDocumentSummary,
    mergeDocumentSummary: params.mergeDocumentSummary,
    nodes: params.explorer.nodes,
    rulesContext: params.rulesContext,
    selectExplorerDocument: routeState.selectExplorerDocument,
  });
  const setDocumentIcon = useSetExplorerDocumentIcon({
    bumpDocumentListRevision: params.bumpDocumentListRevision,
    dbReady: params.appData.infra.dbStatus === "ready",
    documentLinks: explorerDocumentLinks,
    documentQueries: params.documentQueries,
    domainScope: params.appData.state.domainScope,
    mergeDocumentSummary: params.mergeDocumentSummary,
  });
  const { deleteDocument, purgeDocument } = useExplorerDocumentTrashActions({
    appData: params.appData,
    beginSelectionFollowUp,
    bumpDocumentListRevision: params.bumpDocumentListRevision,
    explorer: params.explorer,
    moveDocument: selectedNoteStructuralState.moveDocument,
    onDocumentLinksChanged: params.onDocumentLinksChanged,
    purgeDocument: selectedNoteStructuralState.purgeDocument,
    reportBackgroundError,
  });

  return {
    consumeInitialDocumentEditing:
      initialDocumentEditing.consumeInitialDocumentEditing,
    deleteDocument,
    documentVersionCopy,
    markDocumentStartsInEditMode:
      initialDocumentEditing.markDocumentStartsInEditMode,
    openInlineDocument,
    purgeDocument,
    selectedDocumentStartsInEditMode,
    setDocumentIcon,
    uploadManager,
  };
}

function useExplorerPanelModalsAndTrash(input: ExplorerPanelActionDeps) {
  const {
    beginSelectionFollowUp,
    explorerDocumentLinks,
    params,
    routeState,
    selectedNoteStructuralState,
  } = input;
  const backgroundErrorRef = useRef<(message: string | null) => void>(
    () => undefined,
  );
  const reportBackgroundError = useCallback(
    (message: string | null) => backgroundErrorRef.current(message),
    [],
  );
  const { moveContainerToTrash, purgeRun, startContainerPurge } =
    useExplorerContainerTrashActions({
      appData: params.appData,
      beginSelectionFollowUp,
      explorer: params.explorer,
      onSettled: params.bumpDocumentListRevision,
      reportBackgroundError,
    });
  const recoveryActions = useExplorerRecoveryDocumentActions({
    bumpDocumentListRevision: params.bumpDocumentListRevision,
    cancelContainerMove: params.explorer.cancelContainerMove,
    discardBlockedContainerCreate:
      params.explorer.discardBlockedContainerCreate,
    documentLinks: explorerDocumentLinks,
    documentQueries: params.documentQueries,
    domainScope: params.appData.state.domainScope,
    expandNode: params.selection.expandNode,
    logError: params.appData.util.logError,
    mergeDocumentSummary: params.mergeDocumentSummary,
    onDocumentLinksChanged: params.onDocumentLinksChanged,
    reportBackgroundError,
    selectedDocumentId: params.selection.selectedDocument?.id ?? null,
    selectExplorerDocument: routeState.selectExplorerDocument,
    selectExplorerItem: routeState.selectExplorerItem,
    setLinkedContainerIdsForDocument: params.setLinkedContainerIdsForDocument,
  });
  const modalState = useExplorerDocumentModalState({
    copyDocument: recoveryActions.copyDocument,
    discardLocalDocument: recoveryActions.discardLocalDocument,
    explorer: params.explorer,
    linkDocument: selectedNoteStructuralState.linkDocument,
    logError: params.appData.util.logError,
    moveDocument: selectedNoteStructuralState.moveDocument,
    documentSummaries: params.documentSummaries,
    linkedContainerIdsByDocumentId: params.linkedContainerIdsByDocumentId,
    online: params.appData.state.online,
    canShareWithPeer: params.canShareWithPeer,
    peerUserId: params.peerUserId,
    rulesContext: params.rulesContext,
    setSelectedId: routeState.selectExplorerItem,
    selectionExpandNode: params.selection.expandNode,
    shareWithUser: params.explorer.shareWithUser,
    startContainerPurge,
    startEmptyTrash: purgeRun.startEmptyTrash,
  });
  useEffect(() => {
    backgroundErrorRef.current = modalState.setBackgroundActionError;
  }, [modalState.setBackgroundActionError]);

  return {
    modalState,
    moveContainerToTrash,
    purgeRun,
    recoveryActions,
    reportBackgroundError,
  };
}

function useExplorerSidebarAndSelection(input: {
  explorerDocumentLinks: ReturnType<typeof useExplorerDocumentLinks>;
  params: ExplorerPanelStateParams;
  routeState: ExplorerRouteState;
  sidebarOrganizationNamesById: ReadonlyMap<string, string>;
}) {
  const {
    explorerDocumentLinks,
    params,
    routeState,
    sidebarOrganizationNamesById,
  } = input;
  const selectedNoteStructuralState = useSelectedDocumentStructuralState({
    appData: explorerDocumentLinks,
    expandNode: params.selection.expandNode,
    linkedContainerIdsByDocumentId: params.linkedContainerIdsByDocumentId,
    loadDocumentSummary: params.loadDocumentSummary,
    loadOrphanedDocumentSummary: params.loadOrphanedDocumentSummary,
    mergeDocumentSummary: params.mergeDocumentSummary,
    nodes: params.explorer.nodes,
    documentSummaries: params.documentSummaries,
    onDocumentLinksChanged: params.onDocumentLinksChanged,
    rulesContext: params.rulesContext,
    setLinkedContainerIdsForDocument: params.setLinkedContainerIdsForDocument,
    selectedDocument: params.selection.selectedDocument,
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
    loadDocumentSummary: params.loadDocumentSummary,
    logError: params.appData.util.logError,
    selectDocument,
    setSelectedId: routeState.selectExplorerItem,
  });
  const contextMenuState = useExplorerContextMenu(
    params.explorer.nodes,
    routeState.selectExplorerItem,
    params.rulesContext,
    params.explorer.trashContainerId,
    params.explorer.trashSystemSlot,
  );
  useExplorerSidebarPanel({
    activeContainerId: params.selection.activeContainerId,
    collapsedIds: params.selection.collapsedIds,
    handleContainerContextMenu: contextMenuState.handleContainerContextMenu,
    organizationNamesById: sidebarOrganizationNamesById,
    primaryOrganizationId: params.primaryOrganizationId,
    recoveryCount: params.recoveryCount,
    folderState: params.folderState,
    selectedId: params.selection.selectedId,
    setSelectedId: routeState.selectExplorerItem,
    setSidebar: params.setSidebar,
    toggleCollapsed: params.selection.toggleCollapsed,
    treeEntries: params.treeEntries,
  });

  return {
    contextMenuState,
    selectDocumentProjection,
    selectedNoteStructuralState,
  };
}

export function useExplorerPanelState(
  params: ExplorerPanelStateParams,
): ExplorerPanelState {
  const explorerDocumentLinks = useExplorerDocumentLinks();
  const routeAndInfo = useExplorerRouteAndInfoState(params);
  const { routeState } = routeAndInfo;
  const { organizationNamesById, sidebarOrganizationNamesById } =
    useExplorerOrganizationNamesState(params);
  const {
    contextMenuState,
    selectDocumentProjection,
    selectedNoteStructuralState,
  } = useExplorerSidebarAndSelection({
    explorerDocumentLinks,
    params,
    routeState,
    sidebarOrganizationNamesById,
  });
  const modalsAndTrash = useExplorerPanelModalsAndTrash({
    beginSelectionFollowUp: routeAndInfo.beginSelectionFollowUp,
    explorerDocumentLinks,
    params,
    routeState,
    selectedNoteStructuralState,
  });
  const actions = useExplorerUploadAndDocumentActions({
    beginSelectionFollowUp: routeAndInfo.beginSelectionFollowUp,
    explorerDocumentLinks,
    params,
    reportBackgroundError: modalsAndTrash.reportBackgroundError,
    routeState,
    selectedNoteStructuralState,
  });

  return {
    ...actions,
    activateLinkedContainer: selectedNoteStructuralState.activateLinkedDocument,
    canMutateDocumentLinks: explorerDocumentLinks.canMutateDocumentLinks,
    contextMenuState,
    loadBlobInfo: routeAndInfo.loadBlobInfo,
    loadContainerInfo: routeAndInfo.loadContainerInfo,
    loadDocumentInfo: routeAndInfo.loadDocumentInfo,
    loadDocumentSummary: routeAndInfo.loadActiveRouteDocumentSummary,
    modalState: modalsAndTrash.modalState,
    moveContainerToTrash: modalsAndTrash.moveContainerToTrash,
    organizationNamesById,
    purgeRun: modalsAndTrash.purgeRun,
    recoveryActions: modalsAndTrash.recoveryActions,
    routeState,
    selectDocumentProjection,
    selectedDocumentLinkedContainerIds:
      selectedNoteStructuralState.selectedDocumentLinkedContainerIds,
    selectedDocumentLinkTargetOptions:
      selectedNoteStructuralState.selectedDocumentLinkTargetOptions,
    selectedDocumentMoveTargetOptions:
      selectedNoteStructuralState.selectedDocumentMoveTargetOptions,
    unlinkDocument: selectedNoteStructuralState.unlinkDocument,
  };
}
