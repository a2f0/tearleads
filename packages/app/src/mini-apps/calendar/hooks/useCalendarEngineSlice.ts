import {
  type CalendarItemRow,
  DOCUMENT_CALENDAR_CATEGORIES,
  type DocumentCalendarCategory,
  type EngineSliceParamsMap,
  type EngineSliceStateMap,
  type EngineSliceView,
} from "@tearleads/client-sdk";
import { useOptionalEngineSlice } from "../../../providers/engine/useEngineSlice";
import {
  type CalendarQueryState,
  INITIAL_CALENDAR_QUERY_STATE,
} from "../model/calendarQueryMachine";

type EngineCalendarItem = EngineSliceStateMap["calendar"]["items"][number];

const CALENDAR_CATEGORY_BY_NAME: ReadonlyMap<string, DocumentCalendarCategory> =
  new Map(DOCUMENT_CALENDAR_CATEGORIES.map((category) => [category, category]));

function parseCalendarCategory(
  value: string,
): DocumentCalendarCategory | undefined {
  return CALENDAR_CATEGORY_BY_NAME.get(value);
}

function mapEngineCalendarItem(
  item: EngineCalendarItem,
  category: DocumentCalendarCategory,
): CalendarItemRow {
  return {
    allDay: item.allDay,
    calendarColor: null,
    canWrite: false,
    category,
    containerId: "",
    documentId: null,
    documentKind: category === "event" ? "calendar" : "document",
    documentTitle: item.title,
    endDate: item.endDate,
    endTime: item.endTime,
    exdates: [],
    itemKey: item.itemKey,
    localId: item.localId,
    location: item.location,
    notes: "",
    repeat: "",
    repeatInterval: 1,
    repeatUntil: null,
    rowId: null,
    startDate: item.startDate,
    startTime: item.startTime,
    timeZone: null,
    title: item.title,
    updatedAt: "",
  };
}

/**
 * Projects a live Rust `"calendar"` ViewModel slice view into the
 * {@link CalendarQueryState} consumed by the Calendar mini-app controller.
 *
 * Projected items are intentionally read-only (`canWrite: false`, `sources: []`)
 * until `EngineWasmCalendarItem` carries container/source write metadata.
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
      status: "error",
      unhydratedDocumentCount: 0,
    };
  }

  const allowedCategories = new Set(categories);
  const items: CalendarItemRow[] = [];
  for (const item of slice.state.items) {
    const category = parseCalendarCategory(item.category);
    if (category === undefined || !allowedCategories.has(category)) {
      continue;
    }
    items.push(mapEngineCalendarItem(item, category));
  }

  return {
    items,
    loadedRange: {
      rangeEnd: slice.state.endDate,
      rangeStart: slice.state.startDate,
    },
    requestId: slice.revision,
    sources: [],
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
