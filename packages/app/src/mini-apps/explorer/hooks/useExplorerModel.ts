import { isContactsSystemContainerNode } from "@tearleads/app-domain/stores/systemContainers";
import type { ContainerNode, DocumentSummary } from "@tearleads/client-sdk";
import { type ReactNode, useMemo } from "react";
import type { RuntimeSnapshot } from "../../../providers/sdk/TearleadsProvider";
import { useDomainDocumentQueries } from "../../../providers/sdk/useDomainDocumentQueries";
import { useDomainStructuralSyncActive } from "../../../providers/sdk/useDomainSyncSnapshot";
import { useTearleadsExternalStoreSnapshot } from "../../../providers/sdk/useTearleadsSubscription";
import { useUploadSelectedTrash } from "../../../providers/system-bootstrap/useUploadSelectedTrash";
import { findCurrentSelfContactLocalId } from "../../../stores/contacts/contactLabels";
import { useContactsStoreForContainer } from "../../../stores/contacts/useContactsStoreForContainer";
import { useCurrentSelfContactIdentity } from "../../../stores/contacts/useCurrentSelfContactIdentity";
import { useCollectionStartupPending } from "../../shared/useCollectionStartupPending";
import {
  canCreateChildContainerByRules,
  canCreateStructuredDocumentInContainerByRules,
  canUploadToContainerByRules,
  canWriteContainerNode,
  createExplorerContainerRulesContext,
  type ExplorerContainerRulesContext,
  hasContainerRules,
} from "../model/containerRules";
import { getDocumentCopyTargetOptions } from "../model/targetOptions";
import { resolveExplorerFolderState } from "../shared/ExplorerFolderStatus";
import { buildExplorerTree } from "../sidebar/explorerTreeModel";
import type { ExplorerModelExplorer } from "./explorerModelTypes";
import type {
  ExplorerModel,
  ExplorerPanelState,
} from "./explorerPanelStateTypes";
import { getSelectedDocumentMutationState } from "./selectedDocumentMutationState";
import { useDocumentLinkProjectionVersion } from "./useDocumentLinkProjectionVersion";
import { useExplorerContextMenuDocumentState } from "./useExplorerContextMenuDocumentState";
import { useExplorerDocumentViewModel } from "./useExplorerDocumentViewModel";
import { useExplorerInteractionState } from "./useExplorerInteractionState";
import { useExplorerPanelState } from "./useExplorerPanelState";
import { useExplorerPrimarySystemContainers } from "./useExplorerPrimarySystemContainers";

function useExplorerRulesAndContacts(params: {
  appData: RuntimeSnapshot;
  explorer: ExplorerModelExplorer;
  selfContactIdentity: ReturnType<typeof useCurrentSelfContactIdentity>;
}) {
  const { appData, explorer, selfContactIdentity } = params;
  const { contactsContainerId, primaryOrganizationId } =
    useExplorerPrimarySystemContainers({
      appData,
      contactsSystemSlot: explorer.contactsSystemSlot,
      nodes: explorer.nodes,
    });
  // The Explorer embeds this Contacts store read-only (self-contact lookup); it
  // never removes contacts, so it needs no Trash resolver.
  const contactsStore = useContactsStoreForContainer(contactsContainerId);
  const contactsSnapshot = useTearleadsExternalStoreSnapshot(contactsStore);
  const currentSelfContactLocalId = useMemo(
    () =>
      findCurrentSelfContactLocalId(
        contactsSnapshot.entries,
        selfContactIdentity,
      ),
    [selfContactIdentity, contactsSnapshot.entries],
  );
  const rulesContext = useMemo(
    () =>
      createExplorerContainerRulesContext({
        builtInSystemContainers: explorer.builtInSystemContainers,
        contactsContainerId,
        contactsSystemSlot: explorer.contactsSystemSlot,
        currentOrganizationId: appData.auth.organizationId ?? null,
        selfContactIdentity,
        trashSystemSlot: explorer.trashSystemSlot,
      }),
    [
      appData.auth.organizationId,
      contactsContainerId,
      selfContactIdentity,
      explorer.builtInSystemContainers,
      explorer.contactsSystemSlot,
      explorer.trashSystemSlot,
    ],
  );

  return {
    contactsEntries: contactsSnapshot.entries,
    currentSelfContactLocalId,
    primaryOrganizationId,
    rulesContext,
  };
}

function resolveActiveContainerCapabilities(params: {
  activeContainerId: string | null;
  activeContainerNode: ContainerNode | undefined;
  contactsSystemSlot: ExplorerModelExplorer["contactsSystemSlot"];
  rulesContext: ExplorerContainerRulesContext;
}) {
  const {
    activeContainerId,
    activeContainerNode,
    contactsSystemSlot,
    rulesContext,
  } = params;
  // Detect the active Contacts folder by its system slot, not by the
  // primary-org-resolved contactsContainerId: that id is null until an
  // organization id is assigned, so an account created offline and not yet
  // synced would fall through to the greyed standard toolbar instead of the New
  // Contact button. The slot is derived from the signing key and is available
  // offline, mirroring how Trash is detected (see isTrashSystemContainerNode).
  const isActiveContactsContainer = isContactsSystemContainerNode(
    activeContainerNode,
    contactsSystemSlot,
  );
  return {
    activeContainerHasRules: hasContainerRules(
      rulesContext,
      activeContainerNode,
    ),
    canCreateChildInActiveContainer:
      activeContainerId !== null &&
      canCreateChildContainerByRules(rulesContext, activeContainerNode),
    canCreateContactInActiveContainer:
      isActiveContactsContainer &&
      activeContainerNode !== undefined &&
      canWriteContainerNode(activeContainerNode),
    canCreateStructuredDocumentInActiveContainer:
      activeContainerId !== null &&
      canCreateStructuredDocumentInContainerByRules(
        rulesContext,
        activeContainerNode,
      ),
    canUploadToActiveContainer:
      activeContainerId !== null &&
      canUploadToContainerByRules(rulesContext, activeContainerNode),
    isActiveContactsContainer,
  };
}

function useCanCopySelectedDocument(params: {
  dbStatus: RuntimeSnapshot["infra"]["dbStatus"];
  documentSummaries: ReadonlyArray<DocumentSummary>;
  nodes: ReadonlyArray<ContainerNode>;
  rulesContext: ExplorerContainerRulesContext;
  selectedDocument: DocumentSummary | undefined;
}) {
  const { dbStatus, documentSummaries, nodes, rulesContext, selectedDocument } =
    params;
  const nodesById = useMemo(
    () => new Map(nodes.map((node) => [node.id, node])),
    [nodes],
  );
  const documentSummariesById = useMemo(
    () => new Map(documentSummaries.map((doc) => [doc.id, doc])),
    [documentSummaries],
  );
  return useMemo(() => {
    if (!selectedDocument || dbStatus !== "ready") return false;
    return (
      getDocumentCopyTargetOptions(
        nodes,
        selectedDocument.id,
        { documentSummariesById, nodesById },
        rulesContext,
      ).length > 0
    );
  }, [
    dbStatus,
    documentSummariesById,
    nodes,
    nodesById,
    rulesContext,
    selectedDocument,
  ]);
}

function pickExplorerPanelModelFields(panelState: ExplorerPanelState) {
  const {
    selectedDocumentLinkedContainerIds: _linked,
    selectedDocumentLinkTargetOptions: _linkTargets,
    selectedDocumentMoveTargetOptions: _moveTargets,
    ...modelFields
  } = panelState;
  return modelFields;
}

function useExplorerDerivedModelState(params: {
  appData: RuntimeSnapshot;
  contactsEntries: ReadonlyArray<{ id: string; userId?: string | null }>;
  documentQueries: ReturnType<typeof useDomainDocumentQueries>;
  explorer: ExplorerModelExplorer;
  panelState: ExplorerPanelState;
  rulesContext: ExplorerContainerRulesContext;
  viewModel: ReturnType<typeof useExplorerDocumentViewModel>;
}) {
  const {
    appData,
    contactsEntries,
    documentQueries,
    explorer,
    panelState,
    rulesContext,
    viewModel,
  } = params;
  const { selection } = viewModel;
  const contextMenuTarget = panelState.contextMenuState.contextMenu?.id;
  const contextMenuContactUserId =
    contextMenuTarget?.kind === "document"
      ? (contactsEntries.find((entry) => entry.id === contextMenuTarget.localId)
          ?.userId ?? null)
      : null;
  const selectedDocumentMutationState = getSelectedDocumentMutationState({
    appData,
    canResolveTrashContainer: explorer.canResolveTrashContainer,
    nodes: explorer.nodes,
    rulesContext,
    selectedDocument: selection.selectedDocument,
    selectedDocumentLinkTargetOptions:
      panelState.selectedDocumentLinkTargetOptions,
    selectedDocumentLinkedContainerIds:
      panelState.selectedDocumentLinkedContainerIds,
    selectedDocumentMoveTargetOptions:
      panelState.selectedDocumentMoveTargetOptions,
    trashContainerId: explorer.trashContainerId,
    trashSystemSlot: explorer.trashSystemSlot,
  });
  const contextMenuDocumentState = useExplorerContextMenuDocumentState({
    accessibleOrganizationIds: viewModel.accessibleOrganizationIds,
    appData,
    documentListRevision: viewModel.documentListRevision,
    canResolveTrashContainer: explorer.canResolveTrashContainer,
    contextMenu: panelState.contextMenuState.contextMenu,
    documentSummaries: viewModel.documentSummaries,
    documentQueries,
    linkedContainerIdsByDocumentId: viewModel.linkedContainerIdsByDocumentId,
    nodes: explorer.nodes,
    rulesContext,
    trashContainerId: explorer.trashContainerId,
    trashSystemSlot: explorer.trashSystemSlot,
  });
  const activeContainerNode = useMemo(
    () =>
      selection.activeContainerId
        ? explorer.nodes.find((node) => node.id === selection.activeContainerId)
        : undefined,
    [explorer.nodes, selection.activeContainerId],
  );
  useUploadSelectedTrash({
    activeContainerNode,
    ensureSystemContainer: explorer.ensureSystemContainer,
    isAuthenticated: appData.auth.isAuthenticated,
    trashSystemSlot: explorer.trashSystemSlot,
  });
  const activeContainerCapabilities = resolveActiveContainerCapabilities({
    activeContainerId: selection.activeContainerId,
    activeContainerNode,
    contactsSystemSlot: explorer.contactsSystemSlot,
    rulesContext,
  });
  const canCopySelectedDocument = useCanCopySelectedDocument({
    dbStatus: appData.infra.dbStatus,
    documentSummaries: viewModel.documentSummaries,
    nodes: explorer.nodes,
    rulesContext,
    selectedDocument: selection.selectedDocument,
  });

  return {
    activeContainerCapabilities,
    canCopySelectedDocument,
    contextMenuContactUserId,
    contextMenuDocumentState,
    selectedDocumentMutationState,
  };
}

function assembleExplorerModel(input: {
  canShareWithPeer: boolean;
  currentSelfContactLocalId: string | null;
  derived: ReturnType<typeof useExplorerDerivedModelState>;
  documentLinkProjectionVersion: number;
  documentQueries: ReturnType<typeof useDomainDocumentQueries>;
  explorer: ExplorerModelExplorer;
  folderState: ReturnType<typeof resolveExplorerFolderState>;
  interaction: ReturnType<typeof useExplorerInteractionState>;
  panelState: ExplorerPanelState;
  peerUserId: string | null;
  viewModel: ReturnType<typeof useExplorerDocumentViewModel>;
}): ExplorerModel {
  const { derived, interaction, panelState, viewModel } = input;
  return {
    ...derived.selectedDocumentMutationState,
    ...derived.activeContainerCapabilities,
    ...derived.contextMenuDocumentState,
    ...pickExplorerPanelModelFields(panelState),
    accessibleOrganizationIds: viewModel.accessibleOrganizationIds,
    canCopySelectedDocument: derived.canCopySelectedDocument,
    canShareWithPeer: input.canShareWithPeer,
    contextMenuContactUserId: derived.contextMenuContactUserId,
    currentSelfContactLocalId: input.currentSelfContactLocalId,
    documentLinkProjectionVersion: input.documentLinkProjectionVersion,
    documentListRevision: viewModel.documentListRevision,
    documentQueries: input.documentQueries,
    documentSummaries: viewModel.documentSummaries,
    explorer: input.explorer,
    folderState: input.folderState,
    handleCancelRefresh: interaction.handleCancelRefresh,
    handleOpenCatchup: interaction.handleOpenCatchup,
    handleRebuild: interaction.handleRebuild,
    handleRefresh: interaction.handleRefresh,
    hasDetachedRecoveryItems:
      viewModel.recoverySummary.detachedOrgItemCount > 0,
    isRefreshing: interaction.isRefreshing,
    linkedContainerIdsByDocumentId: viewModel.linkedContainerIdsByDocumentId,
    onRecoveryChanged: viewModel.bumpDocumentListRevision,
    peerUserId: input.peerUserId,
    recoveryCount: viewModel.recoveryCount,
    refreshError: interaction.refreshError,
    selection: viewModel.selection,
  };
}

function useExplorerFolderStatusState(params: {
  appData: RuntimeSnapshot;
  explorer: ExplorerModelExplorer;
  isRefreshing: boolean;
}) {
  const { appData, explorer, isRefreshing } = params;
  const startupPending = useCollectionStartupPending(explorer.nodes.length);
  const syncActive = useDomainStructuralSyncActive(appData.state.domainScope);
  return resolveExplorerFolderState({
    count: explorer.nodes.length,
    knownCount: explorer.knownNodes.length,
    online: appData.state.online,
    ready: explorer.ready,
    refreshing: Boolean(explorer.hydrating) || isRefreshing,
    startupPending,
    syncActive,
  });
}

function useExplorerTreeProjection(params: {
  appData: RuntimeSnapshot;
  baseExplorer: ExplorerModelExplorer;
  documentLinkProjectionVersion: number;
  documentQueries: ReturnType<typeof useDomainDocumentQueries>;
}) {
  const { appData, baseExplorer, documentLinkProjectionVersion } = params;
  const viewModel = useExplorerDocumentViewModel({
    appData,
    documentQueries: params.documentQueries,
    documentLinkProjectionVersion,
    nodes: baseExplorer.nodes,
    ready: baseExplorer.ready,
  });
  const explorer = useMemo(
    () =>
      viewModel.nodes === baseExplorer.nodes
        ? baseExplorer
        : { ...baseExplorer, nodes: viewModel.nodes },
    [baseExplorer, viewModel.nodes],
  );
  const treeEntries = useMemo(
    () => buildExplorerTree(explorer.nodes),
    [explorer.nodes],
  );
  return { explorer, treeEntries, viewModel };
}

export function useExplorerModel(
  appData: RuntimeSnapshot,
  baseExplorer: ExplorerModelExplorer,
  setSidebar: (sidebar: ReactNode | null) => void,
  canShareWithPeer: boolean,
  peerUserId: string | null,
): ExplorerModel {
  const { documentLinkProjectionVersion, handleDocumentLinksChanged } =
    useDocumentLinkProjectionVersion();
  const documentQueries = useDomainDocumentQueries(appData);
  const selfContactIdentity = useCurrentSelfContactIdentity();
  const { explorer, treeEntries, viewModel } = useExplorerTreeProjection({
    appData,
    baseExplorer,
    documentLinkProjectionVersion,
    documentQueries,
  });
  const rulesAndContacts = useExplorerRulesAndContacts({
    appData,
    explorer,
    selfContactIdentity,
  });
  const interaction = useExplorerInteractionState({
    activeContainerId: viewModel.selection.activeContainerId,
    explorer,
    logError: appData.util.logError,
    mergeDocumentSummaries: viewModel.mergeDocumentSummaries,
    onDocumentLinksChanged: handleDocumentLinksChanged,
  });
  const folderState = useExplorerFolderStatusState({
    appData,
    explorer,
    isRefreshing: interaction.isRefreshing,
  });
  const panelState = useExplorerPanelState({
    folderState,
    appData,
    documentQueries,
    explorer,
    bumpDocumentListRevision: viewModel.bumpDocumentListRevision,
    linkedContainerIdsByDocumentId: viewModel.linkedContainerIdsByDocumentId,
    loadDocumentSummary: viewModel.loadDocumentSummary,
    loadOrphanedDocumentSummary: viewModel.loadOrphanedDocumentSummary,
    loadRouteDocumentSummary: viewModel.loadRouteDocumentSummary,
    mergeDocumentSummary: viewModel.mergeDocumentSummary,
    documentSummaries: viewModel.documentSummaries,
    onDocumentLinksChanged: handleDocumentLinksChanged,
    canShareWithPeer,
    peerUserId,
    primaryOrganizationId: rulesAndContacts.primaryOrganizationId,
    recoveryCount: viewModel.recoveryCount,
    rulesContext: rulesAndContacts.rulesContext,
    selection: viewModel.selection,
    setLinkedContainerIdsForDocument:
      viewModel.setLinkedContainerIdsForDocument,
    setSidebar,
    treeEntries,
  });
  const derived = useExplorerDerivedModelState({
    appData,
    contactsEntries: rulesAndContacts.contactsEntries,
    documentQueries,
    explorer,
    panelState,
    rulesContext: rulesAndContacts.rulesContext,
    viewModel,
  });

  return assembleExplorerModel({
    canShareWithPeer,
    currentSelfContactLocalId: rulesAndContacts.currentSelfContactLocalId,
    derived,
    documentLinkProjectionVersion,
    documentQueries,
    explorer,
    folderState,
    interaction,
    panelState,
    peerUserId,
    viewModel,
  });
}
