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

// Claims the host's status bar for as long as it is mounted.
function SearchStatusBarClaim(props: {
  readonly backfillState: DocumentIndexState;
  readonly unhydratedDocumentCount: number;
}) {
  const { backfillState, unhydratedDocumentCount } = props;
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
  return null;
}

/**
 * Shows indexing progress and the not-yet-downloaded notice in the host's
 * status bar. The bar stays claimed while both are absent, so their coming and
 * going never resizes the results pane or moves its centered empty state.
 *
 * A phone has no height to hold in reserve, least of all with its keyboard up,
 * so `compact` claims the bar only while there is something to show in it. The
 * results keep their place then too: the bar takes its line from their bottom.
 */
export function SearchStatusBar(props: {
  readonly backfillState: DocumentIndexState;
  readonly compact: boolean;
  readonly queryState: SearchQueryState;
}) {
  const { backfillState, compact, queryState } = props;
  // Passed as the count, not the query state, so typing does not re-render the
  // bar when nothing it shows has changed.
  const { unhydratedDocumentCount } = queryState;
  if (
    compact &&
    backfillState.status !== "indexing" &&
    unhydratedDocumentCount === 0
  ) {
    return null;
  }
  return (
    <SearchStatusBarClaim
      backfillState={backfillState}
      unhydratedDocumentCount={unhydratedDocumentCount}
    />
  );
}
