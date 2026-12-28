import { expandCalendarOccurrences } from "@tearleads/app-domain/document-types/calendar/calendarRecurrence";
import type {
  CalendarItemRow,
  DocumentIndexState,
} from "@tearleads/client-sdk";
import type { CalendarQueryState } from "../model/calendarQueryMachine";
import type { CalendarVisibleRange } from "../model/calendarRange";
import type { CalendarItemPlace } from "../routes";

/**
 * The item the route names, among the ones loaded for the dates on show.
 *
 * | status      | meaning                                                     |
 * | ----------- | ----------------------------------------------------------- |
 * | closed      | the route names no item                                     |
 * | open        | the item is loaded and falls on the named day               |
 * | other-dates | the calendar shows dates the item is not on                 |
 * | loading     | the item's dates are on their way, or still being indexed   |
 * | downloading | not found, while some documents are still to be downloaded  |
 * | failed      | the item's dates did not load, or could not be indexed      |
 * | gone        | its dates are loaded and it is not among the ones shown     |
 */
export type CalendarOpenItem =
  | {
      readonly status:
        | "closed"
        | "downloading"
        | "failed"
        | "gone"
        | "loading"
        | "other-dates";
    }
  | {
      readonly item: CalendarItemRow;
      readonly occurrenceDate: string;
      readonly status: "open";
    };

function occursOn(item: CalendarItemRow, dateIso: string): boolean {
  return expandCalendarOccurrences(item, dateIso, dateIso).some(
    (occurrence) => occurrence.occurrenceDate === dateIso,
  );
}

export function resolveCalendarOpenItem(input: {
  readonly indexStatus: DocumentIndexState["status"];
  readonly place: CalendarItemPlace | null;
  readonly queryState: CalendarQueryState;
  readonly visibleRange: CalendarVisibleRange;
}): CalendarOpenItem {
  const { indexStatus, place, queryState, visibleRange } = input;
  if (place === null) {
    return { status: "closed" };
  }
  const { itemKey, localId, occurrenceDate } = place;
  const item = queryState.items.find(
    (row) => row.localId === localId && row.itemKey === itemKey,
  );
  if (item && occursOn(item, occurrenceDate)) {
    return { item, occurrenceDate, status: "open" };
  }
  if (
    occurrenceDate < visibleRange.rangeStart ||
    occurrenceDate > visibleRange.rangeEnd
  ) {
    return { status: "other-dates" };
  }
  if (queryState.status === "error" || indexStatus === "error") {
    return { status: "failed" };
  }
  const { loadedRange } = queryState;
  // Until the full query answers, a preview of the dates may stand in for it.
  if (
    indexStatus !== "ready" ||
    queryState.status === "loading" ||
    !queryState.sourcesAuthoritative ||
    loadedRange?.rangeStart !== visibleRange.rangeStart ||
    loadedRange.rangeEnd !== visibleRange.rangeEnd
  ) {
    return { status: "loading" };
  }
  return {
    status: queryState.unhydratedDocumentCount > 0 ? "downloading" : "gone",
  };
}
