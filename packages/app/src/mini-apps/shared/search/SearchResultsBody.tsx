import type {
  ContainerNode,
  DocumentIndexState,
  DocumentSearchDocumentRow,
  DocumentSearchResultRow,
  DocumentSearchSort,
  DocumentSearchSortKey,
} from "@tearleads/client-sdk";
import type { MouseEvent, ReactNode } from "react";
import { MagnifyingGlassIcon } from "../../../components/icons/themedIcons";
import { MiniAppStatePanel } from "../../../components/mini-app/MiniAppLayout";
import type { AvatarUrlById } from "../../../document-types/shared/avatar/useAvatarUrls";
import { SearchResultGrid } from "./SearchResultGrid";
import { SearchResultTable } from "./SearchResultTable";
import type { DisplayedSearchResults } from "./searchQueryMachine";
import { SEARCH_RESULT_LABELS } from "./searchResultLabels";
import type { SearchResultsViewport } from "./useSearchResultsViewport";

export const SEARCH_EMPTY_ICON = (
  <MagnifyingGlassIcon size={40} weight="light" />
);

/**
 * The results area under a search box: the host's prompt until a query has
 * settled, a no-matches panel, or the matches in the chosen item view.
 */
export function SearchResultsBody(props: {
  readonly avatarUrlByLocalId: AvatarUrlById;
  readonly backfillState: DocumentIndexState;
  readonly contextRowKey: string | null;
  readonly hasQuery: boolean;
  readonly isSearching: boolean;
  readonly noMatchesDescription: string;
  readonly nodesById: ReadonlyMap<string, ContainerNode>;
  readonly onFocusSearch?: (() => boolean) | undefined;
  readonly onOpenContainer: (containerId: string) => void;
  readonly onOpenDocument: (row: DocumentSearchDocumentRow) => void;
  readonly onRowContextMenu: (
    event: MouseEvent<HTMLElement>,
    row: DocumentSearchResultRow,
  ) => void;
  readonly onSort: (key: DocumentSearchSortKey) => void;
  readonly online: boolean;
  /** Drawn before any query has settled. */
  readonly prompt: ReactNode;
  readonly results: DisplayedSearchResults;
  /** Count the matches in the sort header, for a host with no count of its own. */
  readonly showMatchCount?: boolean | undefined;
  readonly sort: DocumentSearchSort;
  readonly viewport: SearchResultsViewport;
}) {
  const { results, viewport } = props;
  // Keep the previously settled surface mounted while a fast local search is
  // in flight so typing or backspacing never swaps out the empty panel for a
  // brief table/grid mount or flashes transient loading copy.
  if (!props.hasQuery || results.displayedTotalCount === null) {
    return props.prompt;
  }
  if (results.displayedTotalCount === 0) {
    return (
      <MiniAppStatePanel
        description={
          props.backfillState.status === "indexing"
            ? SEARCH_RESULT_LABELS.emptyNoMatchesWhileIndexingDescription
            : props.noMatchesDescription
        }
        icon={SEARCH_EMPTY_ICON}
        title={SEARCH_RESULT_LABELS.emptyNoMatchesTitle}
      />
    );
  }
  const shared = {
    avatarUrlByLocalId: props.avatarUrlByLocalId,
    contextRowKey: props.contextRowKey,
    frame: viewport.frame,
    frameRef: viewport.frameRef,
    isSearching: props.isSearching,
    matchCount: props.showMatchCount ? results.displayedTotalCount : undefined,
    onFocusSearch: props.onFocusSearch,
    onOpenContainer: props.onOpenContainer,
    onOpenDocument: props.onOpenDocument,
    onRowContextMenu: props.onRowContextMenu,
    onSort: props.onSort,
    resetKey: viewport.resetKey,
    rowHeight: viewport.rowHeight,
    rowOffset: results.servedOffset,
    rows: results.rows,
    sort: props.sort,
    totalCount: results.totalCount,
  };
  if (viewport.view === "grid") {
    return <SearchResultGrid {...shared} columns={viewport.columns} />;
  }
  return (
    <SearchResultTable
      {...shared}
      compact={viewport.compact}
      nodesById={props.nodesById}
      online={props.online}
      view={viewport.view}
    />
  );
}
