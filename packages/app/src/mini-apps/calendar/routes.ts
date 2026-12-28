import type { CalendarItemRow } from "@tearleads/client-sdk";

/** One occurrence of one item: the day it starts names it among its repeats. */
export interface CalendarItemPlace {
  readonly itemKey: string;
  readonly localId: string;
  readonly occurrenceDate: string;
}

/**
 * What Calendar's path names. The dates and the view on show are preferences
 * and navigation, not places, so only an open item has a path of its own.
 */
export type CalendarRoute =
  | { readonly view: "calendar" }
  | { readonly place: CalendarItemPlace; readonly view: "item" };

export const DEFAULT_CALENDAR_ROUTE: CalendarRoute = { view: "calendar" };

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/u;

function isCalendarDate(text: string): boolean {
  const time = ISO_DATE.test(text) ? Date.parse(`${text}T00:00:00Z`) : NaN;
  return (
    !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === text
  );
}

export function getCalendarItemPlace(
  item: Pick<CalendarItemRow, "itemKey" | "localId">,
  occurrenceDate: string,
): CalendarItemPlace {
  return { itemKey: item.itemKey, localId: item.localId, occurrenceDate };
}

/** `items/<document>/<item>/<day>`; anything else shows the calendar. */
export function parseCalendarRouteSegments(
  segments: ReadonlyArray<string>,
): CalendarRoute {
  const [section, localId, itemKey, occurrenceDate] = segments;
  return section === "items" &&
    localId &&
    itemKey &&
    occurrenceDate &&
    isCalendarDate(occurrenceDate)
    ? { place: { itemKey, localId, occurrenceDate }, view: "item" }
    : DEFAULT_CALENDAR_ROUTE;
}

export function formatCalendarRouteSegments(
  route: CalendarRoute,
): ReadonlyArray<string> {
  if (route.view === "calendar") {
    return [];
  }
  const { itemKey, localId, occurrenceDate } = route.place;
  return ["items", localId, itemKey, occurrenceDate];
}
