import type {
  CalendarItemRow,
  DocumentCalendarCategory,
  EngineSliceParamsMap,
  EngineSliceView,
} from "@tearleads/client-sdk";
import {
  mapEngineCalendarItemFull,
  parseEngineCalendarCategory,
} from "../../../providers/engine/search/engineSearchAndCalendar";
import { useOptionalEngineSlice } from "../../../providers/engine/useEngineSlice";
import {
  type CalendarQueryState,
  INITIAL_CALENDAR_QUERY_STATE,
} from "../model/calendarQueryMachine";

/**
 * Projects a live Rust `"calendar"` ViewModel slice view into the
 * {@link CalendarQueryState} consumed by the Calendar mini-app controller,
 * preserving enriched item metadata (`containerId`, `documentId`, `rowId`,
 * `canWrite`, `notes`, `timeZone`, recurrence fields, `calendarColor`, etc.).
 */
export function projectCalendarEngineSliceToQueryState(
  slice: EngineSliceView<"calendar">,
  categories: ReadonlyArray<DocumentCalendarCategory>,
): CalendarQueryState {
  if (slice.status === "loading") {
    return INITIAL_CALENDAR_QUERY_STATE;
  }
  if (slice.status === "error") {
    return {
      items: [],
      loadedRange: null,
      message: slice.error,
      requestId: slice.revision ?? 0,
      sources: [],
      sourcesAuthoritative: false,
      status: "error",
      unhydratedDocumentCount: 0,
    };
  }

  const allowedCategories = new Set(categories);
  const items: CalendarItemRow[] = [];
  for (const item of slice.state.items) {
    const category = parseEngineCalendarCategory(item.category);
    if (category === undefined || !allowedCategories.has(category)) {
      continue;
    }
    const mapped = mapEngineCalendarItemFull(item, category);
    if (mapped) {
      items.push(mapped);
    }
  }

  return {
    items,
    loadedRange: {
      rangeEnd: slice.state.endDate,
      rangeStart: slice.state.startDate,
    },
    requestId: slice.revision,
    sources: [],
    sourcesAuthoritative: false,
    status: "ready",
    unhydratedDocumentCount: 0,
  };
}

/**
 * Subscribes to the live SQLite-backed Rust `"calendar"` ViewModel slice when
 * `EngineProvider` has an open `EngineClient`, or returns `null` in legacy mode.
 */
export function useCalendarEngineSlice(
  params?: EngineSliceParamsMap["calendar"],
): EngineSliceView<"calendar"> | null {
  return useOptionalEngineSlice("calendar", params);
}
