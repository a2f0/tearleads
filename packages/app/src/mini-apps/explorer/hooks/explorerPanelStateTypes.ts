import type {
  ContainerDocumentQueries,
  ContainerItemRow,
  DocumentInfo,
  DocumentSummary,
} from "@tearleads/client-sdk";
import type { MouseEvent, ReactNode } from "react";
import type { RuntimeSnapshot } from "../../../providers/sdk/TearleadsProvider";
import type { ExplorerBlobInfoLoader } from "../../../stores/explorer/blobInfo";
import type { LoadContainerInfo } from "../../../stores/explorer/containerInfo";
import type { ExplorerRouteDocumentSummaryResult } from "../../../stores/explorer/useExplorerDocumentSummaryState";
import type { SetExplorerDocumentIcon } from "../../../stores/explorer/useSetExplorerDocumentIcon";
import type {
  ExplorerContainerContextMenuVariant,
  ExplorerContextMenuState,
  ExplorerMenuDocument,
} from "../context-menu/ExplorerContextMenu";
import type { ExplorerDocumentVersionCopy } from "../detail/history/useExplorerDocumentVersionCopy";
import type { ExplorerRecoveryActions } from "../detail/recovery/useExplorerRecoveryDocumentActions";
import type { ExplorerContainerRulesContext } from "../model/containerRules";
import type { MoveTargetOption } from "../model/targetOptions";
import type { ExplorerPurgeRun } from "../purge-progress/useExplorerPurgeRun";
import type { ExplorerFolderState } from "../shared/ExplorerFolderStatus";
import type { ExplorerTreeEntry } from "../sidebar/explorerTreeModel";
import type {
  ExplorerDocumentMutationAction,
  ExplorerModelExplorer,
} from "./explorerModelTypes";
import type { ExplorerDocumentModalState } from "./useExplorerDocumentModalState";
import type { ExplorerRouteState } from "./useExplorerRoute";
import type { ExplorerSelectionState } from "./useExplorerSelection";
import type { ExplorerUploadManager } from "./useExplorerUploadManager";
import type { OpenInlineDocument } from "./useInlineDocumentAction";

export interface ExplorerContextMenuModel {
  canCreateChildContextMenuNode: boolean;
  canCreateContactContextMenuNode: boolean;
  canCreateStructuredDocumentContextMenuNode: boolean;
  canEmptyTrashContextMenuNode: boolean;
  canMoveToTrashContextMenuNode: boolean;
  canMoveContextMenuNode: boolean;
  canPurgeContextMenuNode: boolean;
  canRenameContextMenuNode: boolean;
  canUploadToContextMenuNode: boolean;
  closeContextMenu: () => void;
  containerContextMenuVariant: ExplorerContainerContextMenuVariant;
  contextMenu: ExplorerContextMenuState | null;
  handleContainerContextMenu: (
    event: MouseEvent<HTMLElement>,
    nodeId: string,
  ) => void;
  handleDocumentContextMenu: (
    event: MouseEvent<HTMLElement>,
    document: ExplorerMenuDocument,
  ) => void;
  handleItemContextMenu: (
    event: MouseEvent<HTMLElement>,
    row: ContainerItemRow,
  ) => void;
}

export interface ExplorerPanelState {
  activateLinkedContainer: ExplorerDocumentMutationAction;
  canMutateDocumentLinks: boolean;
  contextMenuState: ExplorerContextMenuModel;
  deleteDocument: ExplorerDocumentMutationAction;
  documentVersionCopy: ExplorerDocumentVersionCopy;
  uploadManager: ExplorerUploadManager;
  loadBlobInfo: ExplorerBlobInfoLoader;
  loadContainerInfo: LoadContainerInfo;
  loadDocumentInfo: (localId: string) => Promise<DocumentInfo>;
  loadDocumentSummary: (localId: string) => Promise<DocumentSummary | null>;
  modalState: ExplorerDocumentModalState;
  // Move a folder (and its whole subtree) into the Trash system container. The
  // folder counterpart to deleteDocument: a reversible relocation, not a hard
  // delete. Permanent removal is a separate step (purge) offered only once the
  // folder is already under Trash.
  moveContainerToTrash: (containerId: string) => Promise<unknown>;
  purgeRun: ExplorerPurgeRun;
  /** A document is being deleted forever, which has no run of its own. */
  purgingDocument: boolean;
  organizationNamesById: ReadonlyMap<string, string>;
  openInlineDocument: OpenInlineDocument;
  recoveryActions: ExplorerRecoveryActions;
  consumeInitialDocumentEditing: (localId: string) => void;
  // Marks a document to re-enter edit mode on its next mount. Used to keep a
  // structured document in edit mode across the blob-picker round-trip, which
  // navigates away and remounts it.
  markDocumentStartsInEditMode: (localId: string) => void;
  purgeDocument: (
    documentId: string,
    currentContainerId: string,
  ) => Promise<unknown>;
  routeState: ExplorerRouteState;
  selectDocumentProjection: (
    documentId: string,
    containerId: string,
    options?: { replace?: boolean | undefined },
  ) => void;
  selectedDocumentLinkedContainerIds: ReadonlyArray<string>;
  selectedDocumentStartsInEditMode: boolean;
  selectedDocumentLinkTargetOptions: ReadonlyArray<MoveTargetOption>;
  selectedDocumentMoveTargetOptions: ReadonlyArray<MoveTargetOption>;
  setDocumentIcon: SetExplorerDocumentIcon;
  unlinkDocument: ExplorerDocumentMutationAction;
}

export interface ExplorerPanelStateParams {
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
}

export interface ExplorerModel {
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
  loadDocumentInfo: ExplorerPanelState["loadDocumentInfo"];
  loadDocumentSummary: (localId: string) => Promise<DocumentSummary | null>;
  linkedContainerIdsByDocumentId: ReadonlyMap<string, ReadonlyArray<string>>;
  markDocumentStartsInEditMode: ExplorerPanelState["markDocumentStartsInEditMode"];
  modalState: ExplorerPanelState["modalState"];
  moveContainerToTrash: ExplorerPanelState["moveContainerToTrash"];
  purgeRun: ExplorerPanelState["purgeRun"];
  purgingDocument: ExplorerPanelState["purgingDocument"];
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
