import { ArrowSquareOutIcon } from "@phosphor-icons/react/dist/csr/ArrowSquareOut";
import { FolderOpenIcon } from "@phosphor-icons/react/dist/csr/FolderOpen";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import type { DocumentSearchResultRow } from "@tearleads/client-sdk";
import { Menu, MenuItem, type MenuPosition } from "@tearleads/windowing";
import { SEARCH_LABELS } from "../labels";

export function SearchContextMenu(params: {
  readonly onClose: () => void;
  readonly onOpenContainingFolder: (containerId: string) => void;
  readonly onOpenDocument: (row: DocumentSearchResultRow) => void;
  readonly onSearchInFolder: (containerId: string) => void;
  readonly position: MenuPosition;
  readonly row: DocumentSearchResultRow;
}) {
  const {
    onClose,
    onOpenContainingFolder,
    onOpenDocument,
    onSearchInFolder,
    position,
    row,
  } = params;

  return (
    <Menu direction="down" onClose={onClose} position={position}>
      <MenuItem
        icon={ArrowSquareOutIcon}
        label={SEARCH_LABELS.openInExplorerAction}
        onClick={() => {
          onClose();
          onOpenDocument(row);
        }}
      />
      <MenuItem
        icon={FolderOpenIcon}
        label={SEARCH_LABELS.openContainingFolderAction}
        onClick={() => {
          onClose();
          onOpenContainingFolder(row.containerId);
        }}
      />
      <MenuItem
        icon={MagnifyingGlassIcon}
        label={SEARCH_LABELS.searchInContainingFolderAction}
        onClick={() => {
          onClose();
          onSearchInFolder(row.containerId);
        }}
      />
    </Menu>
  );
}
