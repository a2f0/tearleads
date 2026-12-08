import { type RefObject, useEffect, useMemo, useReducer, useRef } from "react";
import { searchLauncherNavItems } from "./launcherSearch";
import {
  IDLE_LAUNCHER_SHEET_SEARCH,
  launcherSheetSearchQuery,
  transitionLauncherSheetSearch,
} from "./launcherSheetSearchMachine";
import { useRoutedPaneNavItems } from "./routedPaneNavItems";

/**
 * The launcher sheet's search: the query, the entries it finds, and the
 * height the sheet holds while searching. Opening the sheet focuses the field,
 * which raises a phone's keyboard; closing it forgets the query.
 */
export function useLauncherSheetSearch({
  appIds,
  drawerOpen,
  sheetRef,
}: {
  appIds: ReadonlyArray<string>;
  drawerOpen: boolean;
  sheetRef: RefObject<HTMLElement | null>;
}) {
  const searchRef = useRef<HTMLInputElement>(null);
  const [state, dispatch] = useReducer(
    transitionLauncherSheetSearch,
    IDLE_LAUNCHER_SHEET_SEARCH,
  );
  const query = launcherSheetSearchQuery(state);
  const navItems = useRoutedPaneNavItems(appIds);
  const matches = useMemo(
    () => searchLauncherNavItems(navItems, query),
    [navItems, query],
  );

  useEffect(() => {
    if (drawerOpen) {
      searchRef.current?.focus();
    } else {
      dispatch({ type: "closed" });
    }
  }, [drawerOpen]);

  const changeQuery = (next: string) =>
    dispatch({
      query: next,
      sheetHeight:
        state.status === "idle"
          ? (sheetRef.current?.offsetHeight ?? null)
          : null,
      type: "query-changed",
    });

  return {
    changeQuery,
    lockedHeight: state.status === "searching" ? state.lockedHeight : null,
    matches,
    query,
    searchRef,
    searching: query.trim() !== "",
  };
}
