import { MenuItem } from "@tearleads/windowing";
import { StarIcon } from "../../../components/icons/themedIcons";
import {
  type FavoriteTarget,
  useOptionalFavorites,
} from "../../../stores/favorites/FavoritesProvider";
import { EXPLORER_LABELS } from "../labels";

export function ExplorerFavoriteMenuItem(params: {
  readonly closeContextMenu: () => void;
  readonly target: FavoriteTarget;
}) {
  const favorites = useOptionalFavorites();
  if (!favorites) {
    return null;
  }

  const favorited = favorites.isFavorite(params.target);

  return (
    <MenuItem
      icon={StarIcon}
      label={
        favorited
          ? EXPLORER_LABELS.removeFromFavoritesAction
          : EXPLORER_LABELS.addToFavoritesAction
      }
      onClick={() => {
        params.closeContextMenu();
        favorites.toggleFavorite(params.target);
      }}
    />
  );
}
