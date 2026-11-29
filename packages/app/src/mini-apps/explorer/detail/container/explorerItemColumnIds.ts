import {
  getVisibleSharedItemColumnIds,
  type SharedItemColumnId,
  TOGGLEABLE_SHARED_ITEM_COLUMN_IDS,
} from "../../../shared/explorer-items/itemColumnIds";

export type ExplorerItemColumnId = SharedItemColumnId;

export const TOGGLEABLE_COLUMN_IDS: ReadonlyArray<ExplorerItemColumnId> =
  TOGGLEABLE_SHARED_ITEM_COLUMN_IDS;

export const getVisibleExplorerItemColumnIds = getVisibleSharedItemColumnIds;
