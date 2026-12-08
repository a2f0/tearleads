import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { searchLauncherNavItems } from "./launcherSearch";
import { useRoutedPaneNavItems } from "./routedPaneNavItems";

/**
 * The launcher sheet's search: the query, the entries it finds, and the
 * sheet's height when the search began, which holds the field in place while
 * the matches narrow. Opening the sheet focuses the field, which raises a
 * phone's keyboard; closing it forgets the query.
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
  const [query, setQuery] = useState("");
  const [searchHeight, setSearchHeight] = useState<number | null>(null);
  const navItems = useRoutedPaneNavItems(appIds);
  const matches = useMemo(
    () => searchLauncherNavItems(navItems, query),
    [navItems, query],
  );

  useEffect(() => {
    if (drawerOpen) {
      searchRef.current?.focus();
      return;
    }
    setQuery("");
    setSearchHeight(null);
  }, [drawerOpen]);

  const changeQuery = (next: string) => {
    if (next === "") {
      setSearchHeight(null);
    } else if (query === "") {
      setSearchHeight(sheetRef.current?.offsetHeight ?? null);
    }
    setQuery(next);
  };

  return {
    changeQuery,
    matches,
    query,
    searchHeight,
    searchRef,
    searching: query.trim() !== "",
  };
}
