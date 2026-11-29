import { ArrowSquareOutIcon } from "@phosphor-icons/react/dist/csr/ArrowSquareOut";
import { FolderOpenIcon } from "@phosphor-icons/react/dist/csr/FolderOpen";
import { StarIcon } from "@phosphor-icons/react/dist/csr/Star";
import type { ContainerItemRow } from "@tearleads/client-sdk";
import { Menu, MenuItem, type MenuPosition } from "@tearleads/windowing";
import { FAVORITES_LABELS } from "../labels";

export function FavoritesContextMenu(params: {
  readonly onClose: () => void;
  readonly onOpenContainingFolder: (containerId: string) => void;
  readonly onOpenItem: (row: ContainerItemRow) => void;
  readonly onRemoveFavorite: (row: ContainerItemRow) => void;
  readonly position: MenuPosition;
  readonly row: ContainerItemRow;
}) {
  const {
    onClose,
    onOpenContainingFolder,
    onOpenItem,
    onRemoveFavorite,
    position,
    row,
  } = params;

  const documentContainerId =
    row.itemKind === "document" ? row.containerId : null;

  return (
    <Menu direction="down" onClose={onClose} position={position}>
      <MenuItem
        icon={ArrowSquareOutIcon}
        label={FAVORITES_LABELS.openInExplorerAction}
        onClick={() => {
          onClose();
          onOpenItem(row);
        }}
      />
      {documentContainerId !== null ? (
        <MenuItem
          icon={FolderOpenIcon}
          label={FAVORITES_LABELS.openContainingFolderAction}
          onClick={() => {
            onClose();
            onOpenContainingFolder(documentContainerId);
          }}
        />
      ) : null}
      <MenuItem
        icon={StarIcon}
        label={FAVORITES_LABELS.removeFromFavoritesAction}
        onClick={() => {
          onClose();
          onRemoveFavorite(row);
        }}
      />
    </Menu>
  );
}
