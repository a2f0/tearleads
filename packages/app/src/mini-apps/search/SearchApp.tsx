import { AppWindow } from "../AppWindow";
import { LocalKeyringUnlockGate } from "../LocalKeyringUnlockGate";
import { SEARCH_LABELS } from "./labels";
import { Search } from "./Search";

export function SearchApp() {
  return (
    <LocalKeyringUnlockGate appName={SEARCH_LABELS.title}>
      <AppWindow>
        <Search />
      </AppWindow>
    </LocalKeyringUnlockGate>
  );
}
