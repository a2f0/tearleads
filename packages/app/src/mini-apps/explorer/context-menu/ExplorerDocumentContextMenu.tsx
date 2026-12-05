import { Menu, MenuItem } from "@tearleads/windowing";
import type { IconGlyph } from "../../../components/icons/iconGlyph";
import {
  ArrowSquareOutIcon,
  ArrowsOutCardinalIcon,
  DownloadSimpleIcon,
  FilePlusIcon,
  InfoIcon,
  LinkSimpleIcon,
  PencilSimpleIcon,
  TrashIcon,
  WarningCircleIcon,
} from "../../../components/icons/themedIcons";
import { CopyIdentityLinkMenuItem } from "../../../components/identity/CopyIdentityLinkMenuItem";
import { DiagnosticMenuItem } from "../../../components/shared/DiagnosticMenuItem";
import type { DiagnosticAction } from "../../../host/AppDiagnostics";
import { isExplorerOrphanedDocumentsId } from "../../../stores/explorer/orphanedDocuments";
import { EXPLORER_LABELS } from "../labels";
import type {
  ExplorerContextMenuState,
  ExplorerContextMenuTarget,
} from "./ExplorerContextMenu";
import { ExplorerFavoriteMenuItem } from "./ExplorerFavoriteMenuItem";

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

export function ExplorerOptionalMenuItem(params: {
  closeContextMenu: () => void;
  disabled: boolean;
  icon: IconGlyph;
  label: string;
  onSelect: () => void;
  diagnosticAction: DiagnosticAction;
}) {
  const { closeContextMenu, disabled, icon, label, onSelect } = params;
  if (disabled) {
    return null;
  }

  return (
    <DiagnosticMenuItem
      icon={icon}
      label={label}
      diagnosticAction={params.diagnosticAction}
      onClick={() => {
        closeContextMenu();
        onSelect();
      }}
    />
  );
}

function ExplorerOrphanedDocumentContextMenu(
  params: ExplorerDocumentContextMenuProps,
) {
  const { closeContextMenu, contextMenu } = params;
  const { localId, containerId } = contextMenu.id;
  return (
    <Menu
      position={contextMenu.position}
      onClose={closeContextMenu}
      direction="down"
    >
      {params.openDocument ? (
        <MenuItem
          icon={ArrowSquareOutIcon}
          label={EXPLORER_LABELS.documentOpenAction}
          onClick={() => {
            closeContextMenu();
            params.openDocument?.(localId, containerId);
          }}
        />
      ) : null}
      <ExplorerOptionalMenuItem
        closeContextMenu={closeContextMenu}
        icon={ArrowsOutCardinalIcon}
        label={EXPLORER_LABELS.documentMoveToFolderAction}
        diagnosticAction="move"
        disabled={!params.canMoveSelectedDocument}
        onSelect={() => params.openMoveDocumentModal(localId)}
      />
      <ExplorerOptionalMenuItem
        closeContextMenu={closeContextMenu}
        icon={FilePlusIcon}
        label={EXPLORER_LABELS.documentSaveCopyAction}
        diagnosticAction="create"
        disabled={
          !params.canCopySelectedDocument || !params.openCopyDocumentModal
        }
        onSelect={() => params.openCopyDocumentModal?.(localId)}
      />
      <MenuItem
        icon={InfoIcon}
        label={EXPLORER_LABELS.documentInfoGetInfoAction}
        onClick={() => {
          closeContextMenu();
          params.openDocumentInfoRoute(localId, containerId);
        }}
      />
      <ExplorerOptionalMenuItem
        closeContextMenu={closeContextMenu}
        icon={TrashIcon}
        label={EXPLORER_LABELS.documentDiscardLocalCopyAction}
        diagnosticAction="delete"
        disabled={
          !params.canDiscardSelectedDocument ||
          !params.openDiscardLocalDocumentModal
        }
        onSelect={() =>
          params.openDiscardLocalDocumentModal?.(localId, "local-copy")
        }
      />
    </Menu>
  );
}

export function ExplorerDocumentContextMenu(
  params: ExplorerDocumentContextMenuProps,
) {
  const { closeContextMenu, contextMenu } = params;
  const { localId, containerId } = contextMenu.id;
  if (isExplorerOrphanedDocumentsId(containerId)) {
    return <ExplorerOrphanedDocumentContextMenu {...params} />;
  }
  return (
    <Menu
      position={contextMenu.position}
      onClose={closeContextMenu}
      direction="down"
    >
      <MenuItem
        icon={InfoIcon}
        label={EXPLORER_LABELS.documentInfoGetInfoAction}
        onClick={() => {
          closeContextMenu();
          params.openDocumentInfoRoute(localId, containerId);
        }}
      />
      <ExplorerFavoriteMenuItem
        closeContextMenu={closeContextMenu}
        target={{ kind: "document", localId }}
      />
      <ExplorerOptionalMenuItem
        closeContextMenu={closeContextMenu}
        icon={PencilSimpleIcon}
        label="Edit"
        diagnosticAction="edit"
        disabled={!params.canEditContextMenuContact}
        onSelect={() => params.editContact(localId, containerId)}
      />
      <CopyIdentityLinkMenuItem
        onSelect={closeContextMenu}
        userId={params.contextMenuContactUserId}
      />
      <ExplorerOptionalMenuItem
        closeContextMenu={closeContextMenu}
        icon={DownloadSimpleIcon}
        label={EXPLORER_LABELS.documentDownloadAction}
        diagnosticAction="export"
        disabled={!params.canDownloadSelectedDocument}
        onSelect={() => params.downloadDocument(localId)}
      />
      <ExplorerOptionalMenuItem
        closeContextMenu={closeContextMenu}
        icon={LinkSimpleIcon}
        label={EXPLORER_LABELS.documentLinkAction}
        diagnosticAction="share"
        disabled={!params.canLinkSelectedDocument}
        onSelect={() => params.openLinkDocumentModal(localId)}
      />
      <ExplorerOptionalMenuItem
        closeContextMenu={closeContextMenu}
        icon={ArrowsOutCardinalIcon}
        label={EXPLORER_LABELS.documentMoveAction}
        diagnosticAction="move"
        disabled={!params.canMoveSelectedDocument}
        onSelect={() => params.openMoveDocumentModal(localId)}
      />
      <ExplorerOptionalMenuItem
        closeContextMenu={closeContextMenu}
        icon={TrashIcon}
        label={EXPLORER_LABELS.documentDeleteAction}
        diagnosticAction="move-to-trash"
        disabled={!params.canDeleteSelectedDocument}
        onSelect={() => void params.deleteDocument(localId, containerId)}
      />
      <ExplorerOptionalMenuItem
        closeContextMenu={closeContextMenu}
        icon={WarningCircleIcon}
        label={EXPLORER_LABELS.documentPurgeAction}
        diagnosticAction="delete"
        disabled={!params.canPurgeSelectedDocument}
        onSelect={() => void params.purgeDocument(localId, containerId)}
      />
    </Menu>
  );
}
