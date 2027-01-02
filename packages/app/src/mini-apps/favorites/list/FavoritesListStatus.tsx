import type { ReactNode } from "react";
import { FAVORITES_LABELS } from "../labels";
import type { FavoritesListProps } from "./favoritesListProps";

function FavoritesEmptyListMessage(
  props: Pick<FavoritesListProps, "onOpenExplorer">,
) {
  return (
    <>
      {FAVORITES_LABELS.emptyListBeforeLink}
      <button
        className="favorites-empty-link"
        onClick={props.onOpenExplorer}
        type="button"
      >
        {FAVORITES_LABELS.emptyListLink}
      </button>
      {FAVORITES_LABELS.emptyListAfterLink}
    </>
  );
}

// What the table and the grid show in place of rows: loading, the load error,
// or the empty list with a link to Explorer.
export function getFavoritesListStatus(
  params: Pick<
    FavoritesListProps,
    "error" | "isLoading" | "onOpenExplorer" | "rows" | "totalCount"
  >,
): ReactNode {
  if (params.rows.length > 0) {
    return null;
  }
  if (params.isLoading) {
    return FAVORITES_LABELS.loadingLabel;
  }
  if (params.error) {
    return params.error;
  }
  return params.totalCount === 0 ? (
    <FavoritesEmptyListMessage onOpenExplorer={params.onOpenExplorer} />
  ) : null;
}
