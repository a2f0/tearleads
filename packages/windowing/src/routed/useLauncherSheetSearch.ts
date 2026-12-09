import {
  type RefObject,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
} from "react";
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
 * which raises a phone's keyboard; closing it forgets the query and lets the
 * keyboard go.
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

  // A layout effect focuses within the tap that opened the sheet, which iOS
  // needs before it raises the keyboard for a field focused from script.
  // `preventScroll` keeps iOS from scrolling the layout viewport to chase the
  // sheet while it is still translated off the bottom of the pane.
  useLayoutEffect(() => {
    if (drawerOpen) {
      searchRef.current?.focus({ preventScroll: true });
      return;
    }
    dispatch({ type: "closed" });
    // With the keyboard up the phone hides its taskbar, so closing cannot
    // return focus to the Menu button. Let go of the field now, so the
    // keyboard leaves with the sheet rather than whenever the browser drops
    // focus from the hidden sheet.
    const focused = sheetRef.current?.ownerDocument.activeElement;
    if (focused instanceof HTMLElement && sheetRef.current?.contains(focused)) {
      focused.blur();
    }
  }, [drawerOpen, sheetRef]);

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
