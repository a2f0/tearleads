import { MiniAppStatus } from "../../components/mini-app/MiniAppLayout";
import type { CalendarController } from "./hooks/useCalendarController";

export function CalendarStatusBanner({
  controller,
}: {
  readonly controller: CalendarController;
}) {
  const { backfillState, queryState, search } = controller;
  if (queryState.status === "error") {
    return (
      <MiniAppStatus as="span" tone="error">
        {queryState.message}
      </MiniAppStatus>
    );
  }
  if (backfillState.status === "error") {
    return (
      <MiniAppStatus as="span" tone="error">
        {backfillState.message}
      </MiniAppStatus>
    );
  }
  if (backfillState.status === "indexing") {
    return (
      <MiniAppStatus as="span">
        Indexing calendar dates ({backfillState.indexedCount} of{" "}
        {backfillState.totalCount})…
      </MiniAppStatus>
    );
  }
  const unhydratedCount = Math.max(
    queryState.unhydratedDocumentCount,
    search.searchState.unhydratedDocumentCount,
  );
  if (unhydratedCount > 0) {
    return (
      <MiniAppStatus as="span">
        {unhydratedCount}{" "}
        {unhydratedCount === 1 ? "document is" : "documents are"} still
        downloading; some dates may appear once synced.
      </MiniAppStatus>
    );
  }
  return null;
}
