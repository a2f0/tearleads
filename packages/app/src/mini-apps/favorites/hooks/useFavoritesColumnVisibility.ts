import {
  type MiniAppColumnVisibility,
  useMiniAppColumnVisibility,
} from "../../../components/mini-app/MiniAppTable";
import {
  type SharedItemColumnId,
  TOGGLEABLE_SHARED_ITEM_COLUMN_IDS,
} from "../../shared/explorer-items/itemColumnIds";
import {
  DEFAULT_HIDDEN_FAVORITES_COLUMNS,
  FAVORITES_COLUMN_STORAGE_KEY,
} from "../list/favoritesColumnPreferences";

export type FavoritesColumnVisibility =
  MiniAppColumnVisibility<SharedItemColumnId>;

export function useFavoritesColumnVisibility(): FavoritesColumnVisibility {
  return useMiniAppColumnVisibility({
    defaultHiddenColumnIds: DEFAULT_HIDDEN_FAVORITES_COLUMNS,
    storageKey: FAVORITES_COLUMN_STORAGE_KEY,
    toggleableColumnIds: TOGGLEABLE_SHARED_ITEM_COLUMN_IDS,
  });
}
