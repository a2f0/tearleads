import type {
  CalendarItemRow,
  DocumentIndexState,
} from "@tearleads/client-sdk";
import { useCallback, useEffect, useMemo } from "react";
import { useVisitedKey } from "../../../components/mini-app/useVisitedKey";
import type { CalendarAgendaEvent } from "../model/calendarAgendaMachine";
import type { CalendarViewMode } from "../model/calendarPreferences";
import type { CalendarQueryState } from "../model/calendarQueryMachine";
import type { CalendarVisibleRange } from "../model/calendarRange";
import { type CalendarItemPlace, getCalendarItemPlace } from "../routes";
import { resolveCalendarOpenItem } from "./calendarOpenItem";
import type { useCalendarItemRoute } from "./useCalendarItemRoute";

/** Matches the key a rendered occurrence has in the views. */
function getOccurrenceKey(place: CalendarItemPlace): string {
  return `${place.localId}:${place.itemKey}:${place.occurrenceDate}`;
}

/**
 * The item open in the calendar's place. Shows the calendar the item's dates,
 * which a link needs to load it, and leaves an item that is gone.
 */
export function useCalendarOpenItem(input: {
  readonly dispatchAgenda: (event: CalendarAgendaEvent) => void;
  readonly indexStatus: DocumentIndexState["status"];
  readonly itemRoute: ReturnType<typeof useCalendarItemRoute>;
  readonly queryState: CalendarQueryState;
  readonly view: CalendarViewMode;
  readonly visibleRange: CalendarVisibleRange;
}) {
  const { dispatchAgenda, indexStatus, itemRoute, queryState, view } = input;
  const { visibleRange } = input;
  const { closeItem, itemPlace, leaveItem, openItemPlace } = itemRoute;
  const openItem = useMemo(
    () =>
      resolveCalendarOpenItem({
        indexStatus,
        place: itemPlace,
        queryState,
        visibleRange,
      }),
    [indexStatus, itemPlace, queryState, visibleRange],
  );
  const { status } = openItem;
  const occurrenceDate = itemPlace?.occurrenceDate ?? null;
  // The agenda finds its place again only by a date it is sent to.
  const showsOtherDates = status === "other-dates" || view === "agenda";
  useEffect(() => {
    if (occurrenceDate !== null && showsOtherDates) {
      dispatchAgenda({ targetDate: occurrenceDate, type: "navigate" });
    }
  }, [dispatchAgenda, occurrenceDate, showsOtherDates]);
  useEffect(() => {
    if (status === "gone") {
      closeItem();
    }
  }, [closeItem, status]);

  const openKey = itemPlace === null ? null : getOccurrenceKey(itemPlace);
  const [visitedKey, setVisitedKey] = useVisitedKey(openKey);
  const viewItem = useCallback(
    (item: CalendarItemRow, date: string) => {
      const place = getCalendarItemPlace(item, date);
      setVisitedKey(getOccurrenceKey(place));
      openItemPlace(place);
    },
    [openItemPlace, setVisitedKey],
  );

  return {
    focusOnOpen: openKey !== null && visitedKey === openKey,
    leaveItem,
    openItem,
    viewItem,
    visitedKey,
  };
}
