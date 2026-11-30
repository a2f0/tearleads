import { type RefObject, useCallback, useRef, useState } from "react";
import { focusFirstResultRow } from "../../shared/search/focusFirstResultRow";
import { focusSearchQueryInput } from "../../shared/search/focusSearchQueryInput";
import { useDebouncedSearchQuery } from "../../shared/search/useDebouncedSearchQuery";

export interface ExplorerFolderHeaderSearch {
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly onChangeQuery: (value: string) => void;
  readonly onFocusResults: () => boolean;
  readonly query: string;
}

/**
 * The folder header's search: the box's text, and the debounced query that
 * swaps the item list for matches. A query belongs to the folder it was typed
 * in, so opening another folder (a match's own, say) shows that folder's
 * items, and so does opening a match's folder when that is this one. ArrowDown
 * in the box moves to the first row of whichever list is showing, and ArrowUp
 * at the top of that list moves back to the box.
 */
export function useExplorerFolderHeaderSearch(folderId: string) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const { effectiveQuery, query, setQuery } = useDebouncedSearchQuery("");
  const [searchedFolderId, setSearchedFolderId] = useState(folderId);
  if (searchedFolderId !== folderId) {
    setSearchedFolderId(folderId);
    setQuery("");
  }
  const focusFirstRow = useCallback(
    () => focusFirstResultRow(panelRef.current),
    [],
  );
  const focusSearch = useCallback(
    () => focusSearchQueryInput(inputRef.current),
    [],
  );
  const header: ExplorerFolderHeaderSearch = {
    inputRef,
    onChangeQuery: setQuery,
    onFocusResults: focusFirstRow,
    query,
  };
  const clear = useCallback(() => setQuery(""), [setQuery]);

  return {
    clear,
    effectiveQuery: effectiveQuery.trim(),
    focusSearch,
    header,
    panelRef,
  };
}
