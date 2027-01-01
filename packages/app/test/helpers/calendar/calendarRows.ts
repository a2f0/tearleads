import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";

/** An all-day event, "Dentist", on 2026-06-10 in the calendar "Personal". */
export function makeCalendarItem(
  overrides: Partial<CalendarItemRow> = {},
): CalendarItemRow {
  return {
    allDay: true,
    calendarColor: "blue",
    canWrite: true,
    category: "event",
    containerId: "root-1",
    documentId: null,
    documentKind: "calendar",
    documentTitle: "Personal",
    endDate: "2026-06-10",
    endTime: null,
    exdates: [],
    itemKey: "event:1",
    localId: "cal-1",
    location: "",
    notes: "",
    repeat: "",
    repeatInterval: 1,
    repeatUntil: null,
    rowId: "1",
    startDate: "2026-06-10",
    startTime: null,
    timeZone: null,
    title: "Dentist",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  };
}

/** A writable blue calendar, "Personal", in the organization's root folder. */
export function makeCalendarSource(
  overrides: Partial<CalendarSourceRow> = {},
): CalendarSourceRow {
  return {
    canWrite: true,
    color: "blue",
    containerId: "root-1",
    containerName: "/",
    description: null,
    documentId: null,
    linkedContainerCount: 1,
    localId: "cal-1",
    organizationId: "org-1",
    timeZone: null,
    title: "Personal",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  };
}
