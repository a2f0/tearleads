import { Menu } from "@tearleads/windowing";
import {
  getExplorerDocumentActions,
  getExplorerDocumentKind,
} from "../model/explorerDocumentActions";
import { ExplorerActionMenuItems } from "./ExplorerActionMenuItems";
import type {
  ExplorerContextMenuState,
  ExplorerContextMenuTarget,
} from "./ExplorerContextMenu";

export type ExplorerDocumentContextMenuState = ExplorerContextMenuState & {
  id: Extract<ExplorerContextMenuTarget, { kind: "document" }>;
};

export interface ExplorerDocumentContextMenuProps {
  canCopySelectedDocument?: boolean | undefined;
  canDeleteSelectedDocument: boolean;
  canDiscardSelectedDocument?: boolean | undefined;
  canDownloadSelectedDocument: boolean;
  canEditContextMenuContact: boolean;
  canLinkSelectedDocument: boolean;
  canMoveSelectedDocument: boolean;
  canPurgeSelectedDocument: boolean;
  closeContextMenu: () => void;
  contextMenu: ExplorerDocumentContextMenuState;
  contextMenuContactUserId: string | null;
  deleteDocument: (localId: string, containerId: string) => Promise<unknown>;
  downloadDocument: (localId: string) => void;
  editContact: (localId: string, containerId: string) => void;
  openCopyDocumentModal?: ((localId: string) => void) | undefined;
  openDiscardLocalDocumentModal?:
    | ((localId: string, discardKind?: "local-edits" | "local-copy") => void)
    | undefined;
  openDocument?: ((localId: string, containerId: string) => void) | undefined;
  openDocumentInfoRoute: (localId: string, containerId: string) => void;
  openLinkDocumentModal: (localId: string) => void;
  openMoveDocumentModal: (localId: string) => void;
  purgeDocument: (localId: string, containerId: string) => Promise<unknown>;
}

/**
 * A document's ⋮ and right-click menu: its kind's menu actions from
 * EXPLORER_DOCUMENT_ACTION_LAYOUTS.
 */
export function ExplorerDocumentContextMenu(
  params: ExplorerDocumentContextMenuProps,
) {
  const { closeContextMenu, contextMenu } = params;
  const target = contextMenu.id;
  const actions = getExplorerDocumentActions(
    getExplorerDocumentKind(target.containerId),
    "menu",
    {
      capabilities: {
        copy:
          params.canCopySelectedDocument === true &&
          params.openCopyDocumentModal !== undefined,
        delete: params.canDeleteSelectedDocument,
        discard:
          params.canDiscardSelectedDocument === true &&
          params.openDiscardLocalDocumentModal !== undefined,
        download: params.canDownloadSelectedDocument,
        editContact: params.canEditContextMenuContact,
        link: params.canLinkSelectedDocument,
        move: params.canMoveSelectedDocument,
        open: params.openDocument !== undefined,
        purge: params.canPurgeSelectedDocument,
      },
      run: {
        copy: ({ localId }) => params.openCopyDocumentModal?.(localId),
        delete: ({ containerId, localId }) =>
          void params.deleteDocument(localId, containerId),
        discardLocalCopy: ({ localId }) =>
          params.openDiscardLocalDocumentModal?.(localId, "local-copy"),
        download: ({ localId }) => params.downloadDocument(localId),
        editContact: ({ containerId, localId }) =>
          params.editContact(localId, containerId),
        getInfo: ({ containerId, localId }) =>
          params.openDocumentInfoRoute(localId, containerId),
        link: ({ localId }) => params.openLinkDocumentModal(localId),
        move: ({ localId }) => params.openMoveDocumentModal(localId),
        moveToFolder: ({ localId }) => params.openMoveDocumentModal(localId),
        open: ({ containerId, localId }) =>
          params.openDocument?.(localId, containerId),
        purge: ({ containerId, localId }) =>
          void params.purgeDocument(localId, containerId),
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
        favoriteTarget={{ kind: "document", localId: target.localId }}
        identityLinkUserId={params.contextMenuContactUserId}
        target={target}
      />
    </Menu>
  );
}
