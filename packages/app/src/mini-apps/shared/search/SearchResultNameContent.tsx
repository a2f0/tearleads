import type { DocumentSearchResultRow } from "@tearleads/client-sdk";
import type { KeyboardRovingItemProps } from "../../../components/mini-app/keyboard/useKeyboardListNavigation";
import { classNames } from "../../../components/shared/classNames";
import type { AvatarUrlById } from "../../../document-types/shared/avatar/useAvatarUrls";
import { renderSharedItemRowVisual } from "../explorer-items/itemVisual";
import { SearchHighlightedText } from "./SearchSnippet";
import { toSearchResultVisualItem } from "./searchQueryMachine";
import "../../../components/mini-app/item-view/MiniAppItemView.css";
import "../../../components/mini-app/tables/MiniAppCompactTable.css";
import "./SearchResults.css";

/** What a folded row says besides its title, having no columns to say it in. */
interface SearchResultFoldedDetails {
  readonly folderName: string | null;
  readonly folderPath: string | null;
  readonly typeLabel: string;
}

/**
 * The text of a folded row at the dense pitch, always two lines: the title with
 * its folder at the trailing edge, over the matching text or, when only the
 * title matched, the type. The row's glyph shows the type either way, so a row
 * with matching text names it to assistive tech alone.
 */
function SearchResultTwoLineCopy(props: {
  readonly details: SearchResultFoldedDetails;
  readonly row: DocumentSearchResultRow;
}) {
  const { folderName, folderPath, typeLabel } = props.details;
  const snippet = props.row.itemKind === "document" ? props.row.snippet : null;

  return (
    <>
      <span className="search-result-title-line">
        <SearchHighlightedText
          className="search-result-title"
          segments={props.row.titleSegments}
        />
        {folderName === null ? null : (
          <span
            className="search-result-folder-name"
            title={folderPath ?? undefined}
          >
            {folderName}
          </span>
        )}
      </span>
      {snippet ? (
        <>
          <SearchHighlightedText
            className="search-snippet"
            segments={snippet.segments}
          />
          <span className="mini-app-compact-table-field-label">
            {typeLabel}
          </span>
        </>
      ) : (
        <span className="search-result-summary-meta">
          <span>{typeLabel}</span>
        </span>
      )}
    </>
  );
}

/** The text of every other row, a line to each thing it says. */
function SearchResultStackedCopy(props: {
  readonly details: SearchResultFoldedDetails | null;
  readonly row: DocumentSearchResultRow;
}) {
  const { details, row } = props;
  const snippet = row.itemKind === "document" ? row.snippet : null;

  return (
    <>
      <SearchHighlightedText
        className="search-result-title"
        segments={row.titleSegments}
      />
      {snippet ? (
        <SearchHighlightedText
          className="search-snippet"
          segments={snippet.segments}
        />
      ) : null}
      {details ? (
        <span className="search-result-summary-meta">
          {details.folderPath ? (
            <>
              <span>{details.folderPath}</span>
              <span>·</span>
            </>
          ) : null}
          <span>{details.typeLabel}</span>
        </span>
      ) : null}
    </>
  );
}

/** A result's name cell: its glyph, title, and matching text, as one button. */
export function SearchResultNameContent(props: {
  readonly avatarUrlByLocalId: AvatarUrlById;
  /** Set on a folded row, whose one column stands for the hidden ones too. */
  readonly foldedDetails: SearchResultFoldedDetails | null;
  readonly keyboardProps: KeyboardRovingItemProps;
  readonly largeRows: boolean;
  readonly onActivate: () => void;
  readonly row: DocumentSearchResultRow;
}) {
  const { foldedDetails, keyboardProps, row } = props;
  const visualItem = toSearchResultVisualItem(row);
  const visualSize = foldedDetails ? "summary" : "inline";

  return (
    <button
      {...keyboardProps}
      className="mini-app-item-row-button search-result-row-button"
      data-container-id={row.itemKind === "container" ? row.id : undefined}
      data-document-local-id={
        row.itemKind === "document" ? row.localId : undefined
      }
      onClick={props.onActivate}
      type="button"
    >
      <span className="mini-app-item-summary search-result-primary">
        <span
          className={classNames(
            "mini-app-item-summary-visual",
            visualSize === "summary" && "mini-app-item-summary-visual--summary",
            "search-result-visual",
          )}
        >
          {renderSharedItemRowVisual(
            {
              avatarUrlByLocalId: props.avatarUrlByLocalId,
              largeRows: props.largeRows,
              row: visualItem,
            },
            visualSize,
          )}
        </span>
        <span className="mini-app-item-summary-copy search-result-copy">
          {foldedDetails && !props.largeRows ? (
            <SearchResultTwoLineCopy details={foldedDetails} row={row} />
          ) : (
            <SearchResultStackedCopy details={foldedDetails} row={row} />
          )}
        </span>
      </span>
    </button>
  );
}
