import { Menu } from "@tearleads/windowing";
import type { ExplorerContextMenuModel } from "../hooks/explorerPanelStateTypes";
import { getExplorerContainerActions } from "../model/explorerContainerActions";
import { ExplorerActionMenuItems } from "./ExplorerActionMenuItems";
import type {
  ExplorerContainerContextMenuVariant,
  ExplorerContextMenuState,
  ExplorerContextMenuTarget,
} from "./ExplorerContextMenu";
import {
  ExplorerDocumentContextMenu,
  type ExplorerDocumentContextMenuState,
} from "./ExplorerDocumentContextMenu";

type ExplorerContainerContextMenuState = ExplorerContextMenuState & {
  id: Extract<ExplorerContextMenuTarget, { kind: "container" }>;
};

function isExplorerDocumentContextMenu(
  contextMenu: ExplorerContextMenuState,
): contextMenu is ExplorerDocumentContextMenuState {
  return contextMenu.id.kind === "document";
}

function isExplorerContainerContextMenu(
  contextMenu: ExplorerContextMenuState,
): contextMenu is ExplorerContainerContextMenuState {
  return contextMenu.id.kind === "container";
}

interface ExplorerContainerContextMenuProps {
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
  contextMenu: ExplorerContainerContextMenuState;
  containerContextMenuVariant: ExplorerContainerContextMenuVariant;
  moveContainerToTrash: (containerId: string) => Promise<unknown>;
  openEmptyTrashModal: (containerId: string) => void;
  openNewContactDocument: (containerId: string) => void;
  triggerUpload: (containerId: string) => void;
  openCreateChildModal: (containerId: string) => void;
  openContainerInfoRoute: (containerId: string) => void;
  openMoveModal: (containerId: string) => void;
  openNewStructuredDocumentRoute: (containerId: string) => void;
  openPurgeModal: (containerId: string) => void;
  openRenameModal: (containerId: string) => void;
  openSearchInContainer: (containerId: string) => void;
}

/**
 * A folder's ⋮ and right-click menu: its kind's menu actions from
 * EXPLORER_CONTAINER_ACTION_LAYOUTS. System folders other than Contacts use
 * the standard layout, whose rules already leave out what they forbid.
 */
function ExplorerContainerContextMenu(
  params: ExplorerContainerContextMenuProps,
) {
  const { closeContextMenu, contextMenu } = params;
  const containerId = contextMenu.id.containerId;
  const actions = getExplorerContainerActions(
    params.containerContextMenuVariant === "contacts" ? "contacts" : "standard",
    "menu",
    {
      capabilities: {
        createChild: params.canCreateChildContextMenuNode,
        createContact: params.canCreateContactContextMenuNode,
        createDocument: params.canCreateStructuredDocumentContextMenuNode,
        emptyTrash: params.canEmptyTrashContextMenuNode,
        move: params.canMoveContextMenuNode,
        moveToTrash: params.canMoveToTrashContextMenuNode,
        purge: params.canPurgeContextMenuNode,
        rename: params.canRenameContextMenuNode,
        upload: params.canUploadToContextMenuNode,
      },
      run: {
        createChild: params.openCreateChildModal,
        emptyTrash: params.openEmptyTrashModal,
        getInfo: params.openContainerInfoRoute,
        move: params.openMoveModal,
        moveToTrash: (id) => void params.moveContainerToTrash(id),
        newContact: params.openNewContactDocument,
        newDocument: params.openNewStructuredDocumentRoute,
        purge: params.openPurgeModal,
        rename: params.openRenameModal,
        search: params.openSearchInContainer,
        upload: params.triggerUpload,
      },
    },
  );
  return (
    <Menu
      position={contextMenu.position}
      onClose={closeContextMenu}
      direction="down"
    >
      <ExplorerActionMenuItems
        actions={actions}
        closeContextMenu={closeContextMenu}
        favoriteTarget={{ containerId, kind: "container" }}
        target={containerId}
      />
    </Menu>
  );
}

// The layer takes the whole context-menu model (capability flags, variant, and
// open-state) plus the document flags and actions resolved outside it.
export function ExplorerContextMenuLayer(params: {
  canCopySelectedDocument?: boolean | undefined;
  canDeleteSelectedDocument: boolean;
  canDiscardSelectedDocument?: boolean | undefined;
  canDownloadSelectedDocument: boolean;
  canEditContextMenuContact: boolean;
  canLinkSelectedDocument: boolean;
  canMoveSelectedDocument: boolean;
  canPurgeSelectedDocument: boolean;
  contextMenuContactUserId: string | null;
  contextMenuState: ExplorerContextMenuModel;
  deleteDocument: (localId: string, containerId: string) => Promise<unknown>;
  downloadDocument: (localId: string) => void;
  editContact: (localId: string, containerId: string) => void;
  moveContainerToTrash: (containerId: string) => Promise<unknown>;
  openContainerInfoRoute: (containerId: string) => void;
  openCopyDocumentModal?: ((localId: string) => void) | undefined;
  openCreateChildModal: (containerId: string) => void;
  openDiscardLocalDocumentModal?:
    | ((localId: string, discardKind?: "local-edits" | "local-copy") => void)
    | undefined;
  openDocument?: ((localId: string, containerId: string) => void) | undefined;
  openDocumentInfoRoute: (localId: string, containerId: string) => void;
  openEmptyTrashModal: (containerId: string) => void;
  openLinkDocumentModal: (localId: string) => void;
  openMoveDocumentModal: (localId: string) => void;
  openMoveModal: (containerId: string) => void;
  openNewContactDocument: (containerId: string) => void;
  openNewStructuredDocumentRoute: (containerId: string) => void;
  openPurgeModal: (containerId: string) => void;
  openRenameModal: (containerId: string) => void;
  openSearchInContainer: (containerId: string) => void;
  purgeDocument: (localId: string, containerId: string) => Promise<unknown>;
  triggerUpload: (containerId: string) => void;
}) {
  const { contextMenuState, ...actions } = params;
  const { contextMenu } = contextMenuState;
  if (!contextMenu) {
    return null;
  }

  if (isExplorerDocumentContextMenu(contextMenu)) {
    return (
      <ExplorerDocumentContextMenu
        {...actions}
        closeContextMenu={contextMenuState.closeContextMenu}
        contextMenu={contextMenu}
      />
    );
  }

  // The target union has exactly two kinds, so a non-document context menu
  // targets a container; TS cannot derive that negative narrowing across the
  // intersection types, hence the positive guard.
  if (!isExplorerContainerContextMenu(contextMenu)) {
    throw new Error("Explorer context menu target has an unknown kind.");
  }

  return (
    <ExplorerContainerContextMenu
      {...actions}
      {...contextMenuState}
      contextMenu={contextMenu}
    />
  );
}
