import {
  DEFAULT_HIDDEN_SHARED_ITEM_COLUMNS,
  type SharedItemColumnId,
} from "../../shared/explorer-items/itemColumnIds";

export const FAVORITES_COLUMN_STORAGE_KEY =
  "tearleads.favorites:hidden-columns";

export const FAVORITES_COLUMN_WIDTHS_STORAGE_KEY =
  "tearleads.favorites:column-widths";

export const DEFAULT_HIDDEN_FAVORITES_COLUMNS: ReadonlyArray<SharedItemColumnId> =
  DEFAULT_HIDDEN_SHARED_ITEM_COLUMNS;
