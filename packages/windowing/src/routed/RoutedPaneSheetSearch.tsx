import type { RefObject } from "react";

/**
 * The launcher sheet's search field. It filters the tiles below it as the
 * user types; Enter opens the first match, ArrowDown moves into the tiles,
 * and Escape clears a query before a second Escape dismisses the sheet.
 */
export function RoutedPaneSheetSearch({
  gridId,
  inputRef,
  onChange,
  onEnterTiles,
  onOpenFirstMatch,
  query,
}: {
  gridId: string;
  inputRef: RefObject<HTMLInputElement | null>;
  onChange: (query: string) => void;
  onEnterTiles: () => void;
  onOpenFirstMatch: () => void;
  query: string;
}) {
  return (
    <div className="routed-pane-sheet-search">
      <input
        aria-controls={gridId}
        aria-label="Search apps"
        autoCapitalize="none"
        autoComplete="off"
        autoCorrect="off"
        className="routed-pane-sheet-search-input"
        enterKeyHint="go"
        placeholder="Search apps"
        ref={inputRef}
        spellCheck={false}
        type="search"
        value={query}
        onChange={(event) => onChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (
            event.altKey ||
            event.ctrlKey ||
            event.metaKey ||
            event.shiftKey ||
            event.nativeEvent.isComposing
          ) {
            return;
          }
          if (event.key === "Enter" && query.trim() !== "") {
            event.preventDefault();
            onOpenFirstMatch();
          } else if (event.key === "ArrowDown") {
            event.preventDefault();
            onEnterTiles();
          } else if (event.key === "Escape" && query !== "") {
            // Claim Escape so the shell keeps the sheet open this time.
            event.preventDefault();
            onChange("");
          }
        }}
      />
    </div>
  );
}
