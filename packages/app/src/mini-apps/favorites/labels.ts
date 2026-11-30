import { MINI_APP_TITLES } from "../catalog";
import { SHARED_ITEM_LABELS } from "../shared/explorer-items/itemLabels";

export const FAVORITES_LABELS = {
  columnsMenuButton: SHARED_ITEM_LABELS.columnsMenuButton,
  columnsMenuStateOff: SHARED_ITEM_LABELS.columnsMenuStateOff,
  columnsMenuStateOn: SHARED_ITEM_LABELS.columnsMenuStateOn,
  // The empty list links to Explorer by its catalog title, so the link reads
  // the same as the launcher entry it opens.
  emptyListBeforeLink: "No favorites yet. Add a folder or document from ",
  emptyListLink: MINI_APP_TITLES.explorer,
  emptyListAfterLink: ".",
  itemCountOne: "item",
  itemCountOther: "items",
  itemViewSwitchToGrid: SHARED_ITEM_LABELS.itemViewSwitchToGrid,
  itemViewSwitchToLargeRows: SHARED_ITEM_LABELS.itemViewSwitchToLargeRows,
  itemViewSwitchToRows: SHARED_ITEM_LABELS.itemViewSwitchToRows,
  loadingLabel: "Loading...",
  openContainingFolderAction: "Open containing folder",
  openInExplorerAction: `Open in ${MINI_APP_TITLES.explorer}`,
  removeFromFavoritesAction: `Remove from ${MINI_APP_TITLES.favorites}`,
  tableLabel: "Favorite items",
  title: MINI_APP_TITLES.favorites,
} as const;

const COUNT_FORMATTER = new Intl.NumberFormat();
const PLURAL_RULES = new Intl.PluralRules();

export function getFavoritesCountLabel(count: number): string {
  const noun =
    PLURAL_RULES.select(count) === "one"
      ? FAVORITES_LABELS.itemCountOne
      : FAVORITES_LABELS.itemCountOther;
  return `${COUNT_FORMATTER.format(count)} ${noun}`;
}
