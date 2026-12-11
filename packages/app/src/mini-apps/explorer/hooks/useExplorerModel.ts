import {
  EXPLORER_TRASH_CONTAINER_ICON,
  isContactsSystemContainerNode,
} from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerDocumentQueries,
  DocumentSummary,
} from "@tearleads/client-sdk";
import { type ReactNode, useEffect, useMemo } from "react";
import {
  type DocumentAvatarSource,
  useDocumentAvatarSource,
} from "../../../document-types/shared/avatar/documentAvatarSource";
import type { RuntimeSnapshot } from "../../../providers/sdk/TearleadsProvider";
import { useDomainDocumentQueries } from "../../../providers/sdk/useDomainDocumentQueries";
import { useDomainStructuralSyncActive } from "../../../providers/sdk/useDomainSyncSnapshot";
import { useTearleadsExternalStoreSnapshot } from "../../../providers/sdk/useTearleadsSubscription";
import { isAwaitingUserEncryptionKeys } from "../../../providers/system-bootstrap/userEncryptionKeyReadiness";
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
  hasContainerRules,
} from "../model/containerRules";
import { getDocumentCopyTargetOptions } from "../model/targetOptions";
import {
  type ExplorerFolderState,
  resolveExplorerFolderState,
} from "../shared/ExplorerFolderStatus";
import { buildExplorerTree } from "../sidebar/explorerTreeModel";
import type {
  ExplorerDocumentMutationAction,
  ExplorerModelExplorer,
} from "./explorerModelTypes";
import type { ExplorerPanelState } from "./explorerPanelStateTypes";
import { getSelectedDocumentMutationState } from "./selectedDocumentMutationState";
import { useDocumentLinkProjectionVersion } from "./useDocumentLinkProjectionVersion";
import { useExplorerContextMenuDocumentState } from "./useExplorerContextMenuDocumentState";
import { useExplorerDocumentViewModel } from "./useExplorerDocumentViewModel";
import { useExplorerInteractionState } from "./useExplorerInteractionState";
import { useExplorerPanelState } from "./useExplorerPanelState";
import { useExplorerPrimarySystemContainers } from "./useExplorerPrimarySystemContainers";
import type { ExplorerSelectionState } from "./useExplorerSelection";

interface ExplorerModel {
  accessibleOrganizationIds: ReadonlyArray<string> | undefined;
  folderState: ExplorerFolderState;
  activeContainerHasRules: boolean;
  activateLinkedContainer: ExplorerPanelState["activateLinkedContainer"];
  canCopyContextMenuDocument: boolean;
  canCopySelectedDocument: boolean;
  canCreateChildInActiveContainer: boolean;
  canCreateContactInActiveContainer: boolean;
  canCreateStructuredDocumentInActiveContainer: boolean;
  canDiscardContextMenuDocument: boolean;
  canUploadToActiveContainer: boolean;
  canDeleteContextMenuDocument: boolean;
  canDeleteSelectedDocument: boolean;
  canDownloadContextMenuDocument: boolean;
  canEditContextMenuContact: boolean;
  canLinkContextMenuDocument: boolean;
  canLinkSelectedDocument: boolean;
  canMoveContextMenuDocument: boolean;
  canMoveSelectedDocument: boolean;
  canMutateDocumentLinks: boolean;
  canPurgeContextMenuDocument: boolean;
  canPurgeSelectedDocument: boolean;
  canShareWithPeer: boolean;
  canUnlinkSelectedDocument: boolean;
  /** The Tearleads user a context-menu contact document names, if any. */
  contextMenuContactUserId: string | null;
  contextMenuState: ExplorerPanelState["contextMenuState"];
  consumeInitialDocumentEditing: ExplorerPanelState["consumeInitialDocumentEditing"];
  deleteDocument: ExplorerPanelState["deleteDocument"];
  purgeDocument: ExplorerPanelState["purgeDocument"];
  documentListRevision: number;
  documentLinkProjectionVersion: number;
  onRecoveryChanged: () => void;
  documentAvatarSource: DocumentAvatarSource;
  documentQueries: ContainerDocumentQueries;
  documentSummaries: ReadonlyArray<DocumentSummary>;
  documentVersionCopy: ExplorerPanelState["documentVersionCopy"];
  explorer: ExplorerModelExplorer;
  handleCancelRefresh: () => void;
  handleOpenCatchup: () => Promise<boolean>;
  handleRebuild: () => Promise<boolean>;
  handleRefresh: () => Promise<boolean>;
  uploadManager: ExplorerPanelState["uploadManager"];
  isActiveContactsContainer: boolean;
  loadBlobInfo: ExplorerPanelState["loadBlobInfo"];
  isRefreshing: boolean;
  loadContainerInfo: ExplorerPanelState["loadContainerInfo"];
  loadDocumentAttributionRanges: ExplorerPanelState["loadDocumentAttributionRanges"];
  loadDocumentInfo: ExplorerPanelState["loadDocumentInfo"];
  loadDocumentSummary: (localId: string) => Promise<DocumentSummary | null>;
  linkedContainerIdsByDocumentId: ReadonlyMap<string, ReadonlyArray<string>>;
  markDocumentStartsInEditMode: ExplorerPanelState["markDocumentStartsInEditMode"];
  modalState: ExplorerPanelState["modalState"];
  moveContainerToTrash: ExplorerPanelState["moveContainerToTrash"];
  purgeRun: ExplorerPanelState["purgeRun"];
  organizationNamesById: ExplorerPanelState["organizationNamesById"];
  openInlineDocument: ExplorerPanelState["openInlineDocument"];
  peerUserId: string | null;
  currentSelfContactLocalId: string | null;
  hasDetachedRecoveryItems: boolean;
  recoveryActions: ExplorerPanelState["recoveryActions"];
  recoveryCount: number;
  refreshError: string | null;
  routeState: ExplorerPanelState["routeState"];
  selectDocumentProjection: ExplorerPanelState["selectDocumentProjection"];
  selection: ExplorerSelectionState;
  selectedDocumentStartsInEditMode: boolean;
  setDocumentIcon: ExplorerPanelState["setDocumentIcon"];
  unlinkDocument: ExplorerDocumentMutationAction;
}

// biome-ignore lint/complexity/noExcessiveLinesPerFunction: The model hook aggregates Explorer route, document, modal, and refresh state for the view.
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
  const {
    accessibleOrganizationIds,
    bumpDocumentListRevision,
    documentListRevision,
    linkedContainerIdsByDocumentId,
    loadDocumentSummary,
    loadOrphanedDocumentSummary,
    loadRouteDocumentSummary,
    mergeDocumentSummaries,
    mergeDocumentSummary,
    nodes,
    documentSummaries,
    recoveryCount,
    recoverySummary,
    selection,
    setLinkedContainerIdsForDocument,
  } = useExplorerDocumentViewModel({
    appData,
    documentQueries,
    documentLinkProjectionVersion,
    nodes: baseExplorer.nodes,
    ready: baseExplorer.ready,
  });
  const explorer = useMemo(
    () =>
      nodes === baseExplorer.nodes ? baseExplorer : { ...baseExplorer, nodes },
    [baseExplorer, nodes],
  );
  const treeEntries = useMemo(
    () => buildExplorerTree(explorer.nodes),
    [explorer.nodes],
  );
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
  // Every listed document whose kind keeps a photo gallery (contacts,
  // appliances, tools) shows its avatar in place of the kind's glyph.
  const documentAvatarSource = useDocumentAvatarSource(
    appData,
    documentQueries,
  );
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
  const {
    handleCancelRefresh,
    handleOpenCatchup,
    handleRebuild,
    handleRefresh,
    isRefreshing,
    refreshError,
  } = useExplorerInteractionState({
    activeContainerId: selection.activeContainerId,
    explorer,
    logError: appData.util.logError,
    mergeDocumentSummaries,
    onDocumentLinksChanged: handleDocumentLinksChanged,
  });
  const startupPending = useCollectionStartupPending(explorer.nodes.length);
  const syncActive = useDomainStructuralSyncActive(appData.state.domainScope);
  const folderState = resolveExplorerFolderState({
    count: explorer.nodes.length,
    knownCount: explorer.knownNodes.length,
    online: appData.state.online,
    ready: explorer.ready,
    refreshing: Boolean(explorer.hydrating) || isRefreshing,
    startupPending,
    syncActive,
  });
  const {
    activateLinkedContainer,
    canMutateDocumentLinks,
    consumeInitialDocumentEditing,
    contextMenuState,
    deleteDocument,
    documentVersionCopy,
    uploadManager,
    loadBlobInfo,
    loadContainerInfo,
    loadDocumentAttributionRanges,
    loadDocumentInfo,
    loadDocumentSummary: loadActiveRouteDocumentSummary,
    markDocumentStartsInEditMode,
    modalState,
    moveContainerToTrash,
    purgeRun,
    organizationNamesById,
    openInlineDocument,
    purgeDocument,
    recoveryActions,
    routeState,
    selectDocumentProjection,
    selectedDocumentStartsInEditMode,
    selectedDocumentLinkedContainerIds,
    selectedDocumentLinkTargetOptions,
    selectedDocumentMoveTargetOptions,
    setDocumentIcon,
    unlinkDocument,
  } = useExplorerPanelState({
    folderState,
    appData,
    documentQueries,
    explorer,
    bumpDocumentListRevision,
    linkedContainerIdsByDocumentId,
    loadDocumentSummary,
    loadOrphanedDocumentSummary,
    loadRouteDocumentSummary,
    mergeDocumentSummary,
    documentSummaries,
    onDocumentLinksChanged: handleDocumentLinksChanged,
    canShareWithPeer,
    peerUserId,
    primaryOrganizationId,
    recoveryCount,
    rulesContext,
    selection,
    setLinkedContainerIdsForDocument,
    setSidebar,
    treeEntries,
  });
  const contextMenuTarget = contextMenuState.contextMenu?.id;
  const contextMenuContactUserId =
    contextMenuTarget?.kind === "document"
      ? (contactsSnapshot.entries.find(
          (entry) => entry.id === contextMenuTarget.localId,
        )?.userId ?? null)
      : null;
  const selectedDocumentMutationState = getSelectedDocumentMutationState({
    appData,
    canResolveTrashContainer: explorer.canResolveTrashContainer,
    nodes: explorer.nodes,
    rulesContext,
    selectedDocument: selection.selectedDocument,
    selectedDocumentLinkTargetOptions,
    selectedDocumentLinkedContainerIds,
    selectedDocumentMoveTargetOptions,
    trashContainerId: explorer.trashContainerId,
    trashSystemSlot: explorer.trashSystemSlot,
  });
  const contextMenuDocumentState = useExplorerContextMenuDocumentState({
    accessibleOrganizationIds,
    appData,
    documentListRevision,
    canResolveTrashContainer: explorer.canResolveTrashContainer,
    contextMenu: contextMenuState.contextMenu,
    documentSummaries,
    documentQueries,
    linkedContainerIdsByDocumentId,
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
  const awaitingUserEncryptionKeys = isAwaitingUserEncryptionKeys(appData);
  useEffect(() => {
    const node = activeContainerNode;
    const activeSystemSlot = node?.systemSlot ?? null;
    if (
      !appData.auth.isAuthenticated ||
      !activeSystemSlot ||
      !node ||
      node.syncState.status !== "local-only" ||
      (activeSystemSlot === explorer.contactsSystemSlot &&
        awaitingUserEncryptionKeys) ||
      (activeSystemSlot !== explorer.contactsSystemSlot &&
        activeSystemSlot !== explorer.trashSystemSlot)
    ) {
      return;
    }

    void explorer
      .ensureSystemContainer(activeSystemSlot, node.name, {
        deferRemoteBootstrap: true,
        ...(activeSystemSlot === explorer.trashSystemSlot
          ? { icon: EXPLORER_TRASH_CONTAINER_ICON }
          : {}),
        skipAdvancedManagedRoot: true,
      })
      .catch(() => undefined);
  }, [
    activeContainerNode,
    appData.auth.isAuthenticated,
    awaitingUserEncryptionKeys,
    explorer.contactsSystemSlot,
    explorer.ensureSystemContainer,
    explorer.trashSystemSlot,
  ]);
  const canCreateStructuredDocumentInActiveContainer =
    selection.activeContainerId !== null &&
    canCreateStructuredDocumentInContainerByRules(
      rulesContext,
      activeContainerNode,
    );
  const canCreateChildInActiveContainer =
    selection.activeContainerId !== null &&
    canCreateChildContainerByRules(rulesContext, activeContainerNode);
  const canUploadToActiveContainer =
    selection.activeContainerId !== null &&
    canUploadToContainerByRules(rulesContext, activeContainerNode);
  const activeContainerHasRules = hasContainerRules(
    rulesContext,
    activeContainerNode,
  );
  // Detect the active Contacts folder by its system slot, not by the
  // primary-org-resolved contactsContainerId: that id is null until an
  // organization id is assigned, so an account created offline and not yet
  // synced would fall through to the greyed standard toolbar instead of the New
  // Contact button. The slot is derived from the signing key and is available
  // offline, mirroring how Trash is detected (see isTrashSystemContainerNode).
  const isActiveContactsContainer = isContactsSystemContainerNode(
    activeContainerNode,
    explorer.contactsSystemSlot,
  );
  const canCreateContactInActiveContainer =
    isActiveContactsContainer &&
    activeContainerNode !== undefined &&
    canWriteContainerNode(activeContainerNode);

  const nodesById = useMemo(
    () => new Map(explorer.nodes.map((node) => [node.id, node])),
    [explorer.nodes],
  );
  const documentSummariesById = useMemo(
    () => new Map(documentSummaries.map((doc) => [doc.id, doc])),
    [documentSummaries],
  );
  const canCopySelectedDocument = useMemo(() => {
    const selectedDoc = selection.selectedDocument;
    if (!selectedDoc || appData.infra.dbStatus !== "ready") return false;
    return (
      getDocumentCopyTargetOptions(
        explorer.nodes,
        selectedDoc.id,
        { documentSummariesById, nodesById },
        rulesContext,
      ).length > 0
    );
  }, [
    appData.infra.dbStatus,
    documentSummariesById,
    explorer.nodes,
    nodesById,
    rulesContext,
    selection.selectedDocument,
  ]);

  return {
    ...selectedDocumentMutationState,
    accessibleOrganizationIds,
    canCopySelectedDocument,
    folderState,
    onRecoveryChanged: bumpDocumentListRevision,
    activeContainerHasRules,
    activateLinkedContainer,
    canCreateChildInActiveContainer,
    canCreateContactInActiveContainer,
    canCreateStructuredDocumentInActiveContainer,
    canUploadToActiveContainer,
    ...contextMenuDocumentState,
    canMutateDocumentLinks,
    canShareWithPeer,
    consumeInitialDocumentEditing,
    contextMenuContactUserId,
    contextMenuState,
    deleteDocument,
    purgeDocument,
    documentLinkProjectionVersion,
    documentListRevision,
    documentAvatarSource,
    documentQueries,
    documentSummaries,
    documentVersionCopy,
    currentSelfContactLocalId,
    explorer,
    handleCancelRefresh,
    handleOpenCatchup,
    handleRebuild,
    handleRefresh,
    uploadManager,
    isActiveContactsContainer,
    loadBlobInfo,
    isRefreshing,
    loadContainerInfo,
    loadDocumentAttributionRanges,
    loadDocumentInfo,
    loadDocumentSummary: loadActiveRouteDocumentSummary,
    linkedContainerIdsByDocumentId,
    markDocumentStartsInEditMode,
    modalState,
    moveContainerToTrash,
    purgeRun,
    organizationNamesById,
    openInlineDocument,
    peerUserId,
    hasDetachedRecoveryItems: recoverySummary.detachedOrgItemCount > 0,
    recoveryActions,
    recoveryCount,
    refreshError,
    routeState,
    selectDocumentProjection,
    selection,
    selectedDocumentStartsInEditMode,
    setDocumentIcon,
    unlinkDocument,
  };
}
