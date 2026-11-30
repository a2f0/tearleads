import type { DocumentSearchResultRow } from "@tearleads/client-sdk";
import { Menu, MenuItem, type MenuPosition } from "@tearleads/windowing";
import {
  ArrowSquareOutIcon,
  FolderOpenIcon,
  MagnifyingGlassIcon,
} from "../../../components/icons/themedIcons";
import { SEARCH_RESULT_LABELS } from "./searchResultLabels";

/**
 * A search result's menu. Each host names its open action (Search opens the
 * document in Explorer; Explorer opens it in place) and may leave out "Search
 * in this folder" when it has no scope to hand the folder to.
 */
export function SearchContextMenu(params: {
  readonly onClose: () => void;
  readonly onOpenContainingFolder: (containerId: string) => void;
  readonly onOpenDocument: (row: DocumentSearchResultRow) => void;
  readonly onSearchInFolder?: ((containerId: string) => void) | undefined;
  readonly openDocumentLabel: string;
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
        label={params.openDocumentLabel}
        onClick={() => {
          onClose();
          onOpenDocument(row);
        }}
      />
      <MenuItem
        icon={FolderOpenIcon}
        label={SEARCH_RESULT_LABELS.openContainingFolderAction}
        onClick={() => {
          onClose();
          onOpenContainingFolder(row.containerId);
        }}
      />
      {onSearchInFolder ? (
        <MenuItem
          icon={MagnifyingGlassIcon}
          label={SEARCH_RESULT_LABELS.searchInContainingFolderAction}
          onClick={() => {
            onClose();
            onSearchInFolder(row.containerId);
          }}
        />
      ) : null}
    </Menu>
  );
}
