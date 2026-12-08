import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import {
  type ContainerItemRow,
  getStoredDocumentTypeLabel,
} from "@tearleads/client-sdk";

export const SHARED_ITEM_LABELS = {
  columnsMenuButton: "Columns",
  columnsMenuStateOff: "Off",
  columnsMenuStateOn: "On",
  columnSortedAscending: "sorted ascending",
  columnSortedDescending: "sorted descending",
  dateCreatedColumn: "Date created",
  dateModifiedColumn: "Date modified",
  dateModifiedColumnCompact: "Modified",
  folderType: "Folder",
  itemActionsButtonPrefix: "Actions for",
  itemActionsColumn: "Actions",
  itemNameColumn: "Name",
  itemSortMenuLabel: "Sort items",
  itemSortReverseAction: "Reverse order",
  itemSyncColumn: "Sync",
  itemTypeColumn: "Type",
  itemViewSwitchToGrid: "Switch to grid",
  itemViewSwitchToLargeRows: "Switch to large rows",
  itemViewSwitchToRows: "Switch to small rows",
  unknownDate: "Unknown",
} as const;

function capitalizeSharedItemLabel(label: string): string {
  return label.charAt(0).toUpperCase() + label.slice(1);
}

export function getSharedContainerItemTypeLabel(row: ContainerItemRow): string {
  if (row.itemKind === "container") {
    return SHARED_ITEM_LABELS.folderType;
  }

  return capitalizeSharedItemLabel(
    getStoredDocumentTypeLabel(
      row.documentKind,
      APP_DOCUMENT_PROJECTOR_DEFINITIONS,
    ),
  );
}
