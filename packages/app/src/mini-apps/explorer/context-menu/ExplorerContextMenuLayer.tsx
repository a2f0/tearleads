import { Menu, MenuItem } from "@tearleads/windowing";
import {
  AddressBookIcon,
  ArrowsOutCardinalIcon,
  FilePlusIcon,
  FolderPlusIcon,
  InfoIcon,
  MagnifyingGlassIcon,
  PencilSimpleIcon,
  TrashIcon,
  UploadSimpleIcon,
  WarningCircleIcon,
} from "../../../components/icons/themedIcons";
import { DiagnosticMenuItem } from "../../../components/shared/DiagnosticMenuItem";
import type { ExplorerContextMenuModel } from "../hooks/explorerPanelStateTypes";
import { EXPLORER_LABELS } from "../labels";
import type {
  ExplorerContainerContextMenuVariant,
  ExplorerContextMenuState,
  ExplorerContextMenuTarget,
} from "./ExplorerContextMenu";
import {
  ExplorerDocumentContextMenu,
  type ExplorerDocumentContextMenuState,
  ExplorerOptionalMenuItem,
} from "./ExplorerDocumentContextMenu";
import { ExplorerFavoriteMenuItem } from "./ExplorerFavoriteMenuItem";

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

type ExplorerContactsContainerContextMenuProps = Pick<
  ExplorerContainerContextMenuProps,
  | "canCreateContactContextMenuNode"
  | "closeContextMenu"
  | "contextMenu"
  | "openContainerInfoRoute"
  | "openNewContactDocument"
  | "openSearchInContainer"
>;

function ExplorerContactsContainerContextMenu(
  params: ExplorerContactsContainerContextMenuProps,
) {
  const {
    canCreateContactContextMenuNode,
    closeContextMenu,
    contextMenu,
    openContainerInfoRoute,
    openNewContactDocument,
    openSearchInContainer,
  } = params;
  const containerId = contextMenu.id.containerId;

  return (
    <Menu
      position={contextMenu.position}
      onClose={closeContextMenu}
      direction="down"
    >
      <MenuItem
        icon={MagnifyingGlassIcon}
        label={EXPLORER_LABELS.searchFolderAction}
        onClick={() => {
          closeContextMenu();
          openSearchInContainer(containerId);
        }}
      />
      <MenuItem
        icon={InfoIcon}
        label={EXPLORER_LABELS.documentInfoGetInfoAction}
        onClick={() => {
          closeContextMenu();
          openContainerInfoRoute(containerId);
        }}
      />
      <ExplorerFavoriteMenuItem
        closeContextMenu={closeContextMenu}
        target={{ containerId, kind: "container" }}
      />
      <DiagnosticMenuItem
        icon={AddressBookIcon}
        label={EXPLORER_LABELS.newContactAction}
        diagnosticAction="create"
        disabled={!canCreateContactContextMenuNode}
        onClick={() => {
          closeContextMenu();
          openNewContactDocument(containerId);
        }}
      />
    </Menu>
  );
}

// The non-destructive container actions (create/upload/rename/move/info). Kept as
// a fragment so ExplorerStandardContainerContextMenu stays a thin Menu wrapper;
// Menu renders its children directly, so the split is DOM-identical.
function ExplorerContainerEditMenuItems(
  params: ExplorerContainerContextMenuProps,
) {
  const {
    canCreateChildContextMenuNode,
    canCreateStructuredDocumentContextMenuNode,
    canMoveContextMenuNode,
    canRenameContextMenuNode,
    canUploadToContextMenuNode,
    closeContextMenu,
    contextMenu,
    triggerUpload,
    openCreateChildModal,
    openContainerInfoRoute,
    openMoveModal,
    openNewStructuredDocumentRoute,
    openRenameModal,
    openSearchInContainer,
  } = params;
  const containerId = contextMenu.id.containerId;
  const optionalActionProps = { closeContextMenu };

  return (
    <>
      <ExplorerOptionalMenuItem
        {...optionalActionProps}
        icon={FilePlusIcon}
        label={EXPLORER_LABELS.newStructuredDocumentAction}
        diagnosticAction="create"
        disabled={!canCreateStructuredDocumentContextMenuNode}
        onSelect={() => openNewStructuredDocumentRoute(containerId)}
      />
      <ExplorerOptionalMenuItem
        {...optionalActionProps}
        icon={FolderPlusIcon}
        label={EXPLORER_LABELS.createChildFolderAction}
        diagnosticAction="create"
        disabled={!canCreateChildContextMenuNode}
        onSelect={() => openCreateChildModal(containerId)}
      />
      <ExplorerOptionalMenuItem
        {...optionalActionProps}
        icon={UploadSimpleIcon}
        label={EXPLORER_LABELS.uploadAction}
        diagnosticAction="import"
        disabled={!canUploadToContextMenuNode}
        onSelect={() => triggerUpload(containerId)}
      />
      <ExplorerOptionalMenuItem
        {...optionalActionProps}
        icon={PencilSimpleIcon}
        label="Rename"
        diagnosticAction="edit"
        disabled={!canRenameContextMenuNode}
        onSelect={() => openRenameModal(containerId)}
      />
      <ExplorerOptionalMenuItem
        {...optionalActionProps}
        icon={ArrowsOutCardinalIcon}
        label="Move"
        diagnosticAction="move"
        disabled={!canMoveContextMenuNode}
        onSelect={() => openMoveModal(containerId)}
      />
      <MenuItem
        icon={MagnifyingGlassIcon}
        label={EXPLORER_LABELS.searchFolderAction}
        onClick={() => {
          closeContextMenu();
          openSearchInContainer(containerId);
        }}
      />
      <MenuItem
        icon={InfoIcon}
        label={EXPLORER_LABELS.documentInfoGetInfoAction}
        onClick={() => {
          closeContextMenu();
          openContainerInfoRoute(containerId);
        }}
      />
      <ExplorerFavoriteMenuItem
        closeContextMenu={closeContextMenu}
        target={{ containerId, kind: "container" }}
      />
    </>
  );
}

// The destructive container actions (empty-trash/move-to-trash/purge), gated
// independently by the capability flags the panel state resolves.
function ExplorerContainerDestructiveMenuItems(
  params: ExplorerContainerContextMenuProps,
) {
  const {
    canEmptyTrashContextMenuNode,
    canMoveToTrashContextMenuNode,
    canPurgeContextMenuNode,
    closeContextMenu,
    contextMenu,
    moveContainerToTrash,
    openEmptyTrashModal,
    openPurgeModal,
  } = params;
  const containerId = contextMenu.id.containerId;
  const optionalActionProps = { closeContextMenu };

  return (
    <>
      <ExplorerOptionalMenuItem
        {...optionalActionProps}
        icon={TrashIcon}
        label={EXPLORER_LABELS.containerEmptyTrashAction}
        diagnosticAction="empty-trash"
        disabled={!canEmptyTrashContextMenuNode}
        onSelect={() => openEmptyTrashModal(containerId)}
      />
      <ExplorerOptionalMenuItem
        {...optionalActionProps}
        icon={TrashIcon}
        label={EXPLORER_LABELS.containerMoveToTrashAction}
        diagnosticAction="move-to-trash"
        disabled={!canMoveToTrashContextMenuNode}
        onSelect={() => void moveContainerToTrash(containerId)}
      />
      <ExplorerOptionalMenuItem
        {...optionalActionProps}
        icon={WarningCircleIcon}
        label={EXPLORER_LABELS.documentPurgeAction}
        disabled={!canPurgeContextMenuNode}
        diagnosticAction="delete"
        onSelect={() => openPurgeModal(containerId)}
      />
    </>
  );
}

function ExplorerStandardContainerContextMenu(
  params: ExplorerContainerContextMenuProps,
) {
  return (
    <Menu
      position={params.contextMenu.position}
      onClose={params.closeContextMenu}
      direction="down"
    >
      <ExplorerContainerEditMenuItems {...params} />
      <ExplorerContainerDestructiveMenuItems {...params} />
    </Menu>
  );
}

function ExplorerContainerContextMenu(
  params: ExplorerContainerContextMenuProps,
) {
  if (params.containerContextMenuVariant === "contacts") {
    return (
      <ExplorerContactsContainerContextMenu
        closeContextMenu={params.closeContextMenu}
        canCreateContactContextMenuNode={params.canCreateContactContextMenuNode}
        contextMenu={params.contextMenu}
        openContainerInfoRoute={params.openContainerInfoRoute}
        openNewContactDocument={params.openNewContactDocument}
        openSearchInContainer={params.openSearchInContainer}
      />
    );
  }

  return <ExplorerStandardContainerContextMenu {...params} />;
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
