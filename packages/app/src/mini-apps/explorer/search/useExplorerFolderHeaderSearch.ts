import {
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { focusFirstResultRow } from "../../shared/search/focusFirstResultRow";
import { focusSearchQueryInput } from "../../shared/search/focusSearchQueryInput";
import { useDebouncedSearchQuery } from "../../shared/search/useDebouncedSearchQuery";
import { isFocusInExplorerPopup } from "../detail/item-views/explorerItemList";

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
 * at the top of that list moves back to the box. `autoFocus` focuses the box
 * once, as Explorer opens, unless a dialog or popup menu holds focus.
 */
export function useExplorerFolderHeaderSearch(
  folderId: string,
  autoFocus?: {
    readonly onConsumed?: (() => void) | undefined;
    readonly requested: boolean | undefined;
  },
) {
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
  const autoFocusRequested = autoFocus?.requested === true;
  const onAutoFocusConsumed = autoFocus?.onConsumed;
  useEffect(() => {
    if (!autoFocusRequested) {
      return;
    }
    onAutoFocusConsumed?.();
    const input = inputRef.current;
    if (input && !isFocusInExplorerPopup(input.ownerDocument)) {
      focusSearchQueryInput(input);
    }
  }, [autoFocusRequested, onAutoFocusConsumed]);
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
