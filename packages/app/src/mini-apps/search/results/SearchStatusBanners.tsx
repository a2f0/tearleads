import { MiniAppProgressBar } from "../../../components/mini-app/controls/MiniAppProgressBar";
import { MiniAppStatus } from "../../../components/mini-app/MiniAppLayout";
import {
  getSearchBackfillProgressLabel,
  getSearchUnhydratedNotice,
} from "../labels";
import type {
  SearchBackfillState,
  SearchQueryState,
} from "../model/searchStateMachine";

export function SearchErrorBanners(props: {
  readonly backfillState: SearchBackfillState;
  readonly queryState: SearchQueryState;
}) {
  const { backfillState, queryState } = props;

  return (
    <>
      {backfillState.status === "error" ? (
        <MiniAppStatus role="alert" tone="error">
          {backfillState.message}
        </MiniAppStatus>
      ) : null}
      {queryState.status === "error" ? (
        <MiniAppStatus role="alert" tone="error">
          {queryState.message}
        </MiniAppStatus>
      ) : null}
    </>
  );
}

function hasSearchStatusFooter(
  backfillState: SearchBackfillState,
  queryState: SearchQueryState,
): boolean {
  return (
    backfillState.status === "indexing" ||
    queryState.unhydratedDocumentCount > 0
  );
}

export function SearchStatusFooter(props: {
  readonly backfillState: SearchBackfillState;
  readonly queryState: SearchQueryState;
}) {
  const { backfillState, queryState } = props;
  if (!hasSearchStatusFooter(backfillState, queryState)) {
    return null;
  }

  return (
    <div className="search-status-footer">
      {backfillState.status === "indexing" ? (
        <div className="search-backfill-status">
          <MiniAppStatus tone="muted">
            {getSearchBackfillProgressLabel(backfillState)}
          </MiniAppStatus>
          <MiniAppProgressBar
            label={getSearchBackfillProgressLabel(backfillState)}
            percent={Math.round(
              (backfillState.indexedCount /
                Math.max(1, backfillState.totalCount)) *
                100,
            )}
          />
        </div>
      ) : null}
      {queryState.unhydratedDocumentCount > 0 ? (
        <MiniAppStatus tone="muted">
          {getSearchUnhydratedNotice(queryState.unhydratedDocumentCount)}
        </MiniAppStatus>
      ) : null}
    </div>
  );
}
