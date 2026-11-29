import { AppWindow } from "../AppWindow";
import { LocalKeyringUnlockGate } from "../LocalKeyringUnlockGate";
import { Favorites } from "./Favorites";
import { FAVORITES_LABELS } from "./labels";

export function FavoritesApp() {
  return (
    <LocalKeyringUnlockGate appName={FAVORITES_LABELS.title}>
      <AppWindow>
        <Favorites />
      </AppWindow>
    </LocalKeyringUnlockGate>
  );
}
