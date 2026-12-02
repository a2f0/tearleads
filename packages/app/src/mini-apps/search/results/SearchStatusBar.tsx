import type { DocumentIndexState } from "@tearleads/client-sdk";
import { useWindowStatusBar } from "@tearleads/windowing";
import { useMemo } from "react";
import { MiniAppProgressBar } from "../../../components/mini-app/controls/MiniAppProgressBar";
import { MiniAppStatus } from "../../../components/mini-app/MiniAppLayout";
import type { SearchQueryState } from "../../shared/search/searchQueryMachine";
import {
  getSearchBackfillProgressLabel,
  getSearchUnhydratedNotice,
  SEARCH_LABELS,
} from "../labels";

function SearchIndexingStatus(props: {
  readonly indexedCount: number;
  readonly totalCount: number;
}) {
  const progressLabel = getSearchBackfillProgressLabel(props);

  return (
    <div className="search-statusbar-indexing">
      <MiniAppStatus as="span" className="search-statusbar-text">
        {progressLabel}
      </MiniAppStatus>
      <MiniAppProgressBar
        className="search-statusbar-progress"
        label={SEARCH_LABELS.backfillProgressLabel}
        percent={Math.round(
          (props.indexedCount / Math.max(1, props.totalCount)) * 100,
        )}
      />
    </div>
  );
}

function SearchStatusBarContent(props: {
  readonly backfillState: DocumentIndexState;
  readonly unhydratedDocumentCount: number;
}) {
  const { backfillState, unhydratedDocumentCount } = props;
  const unhydratedNotice =
    unhydratedDocumentCount > 0
      ? getSearchUnhydratedNotice(unhydratedDocumentCount)
      : null;

  return (
    <div className="search-statusbar">
      {backfillState.status === "indexing" ? (
        <SearchIndexingStatus
          indexedCount={backfillState.indexedCount}
          totalCount={backfillState.totalCount}
        />
      ) : null}
      {unhydratedNotice !== null ? (
        <MiniAppStatus
          as="span"
          className="search-statusbar-text search-statusbar-unhydrated"
          title={unhydratedNotice}
        >
          {unhydratedNotice}
        </MiniAppStatus>
      ) : null}
    </div>
  );
}

/**
 * Claims the host's status bar for Search while it is mounted and shows
 * indexing progress and the not-yet-downloaded notice there. The bar stays
 * claimed while both are absent, so their coming and going never resizes the
 * results pane or moves its centered empty state.
 */
export function useSearchStatusBar(
  backfillState: DocumentIndexState,
  queryState: SearchQueryState,
): void {
  // Keyed on the count, not the query state, so typing does not re-render the
  // bar when nothing it shows has changed.
  const { unhydratedDocumentCount } = queryState;
  const content = useMemo(
    () => (
      <SearchStatusBarContent
        backfillState={backfillState}
        unhydratedDocumentCount={unhydratedDocumentCount}
      />
    ),
    [backfillState, unhydratedDocumentCount],
  );
  useWindowStatusBar(content);
}
