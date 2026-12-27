import { describe, expect, test } from "bun:test";
import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";
import {
  INITIAL_CALENDAR_QUERY_STATE,
  transitionCalendarQueryState,
} from "./calendarQueryMachine";

const SAMPLE_SOURCE: CalendarSourceRow = {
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
};

const SAMPLE_ITEM: CalendarItemRow = {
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
  itemKey: "event:r1",
  localId: "cal-1",
  location: "",
  notes: "",
  repeat: "",
  repeatInterval: 1,
  repeatUntil: null,
  rowId: "r1",
  startDate: "2026-06-10",
  startTime: null,
  timeZone: null,
  title: "Standup",
  updatedAt: "2026-06-01T00:00:00.000Z",
};

describe("calendarQueryMachine", () => {
  test("rejects stale query completions by requestId and clears data on reset", () => {
    let query = transitionCalendarQueryState(INITIAL_CALENDAR_QUERY_STATE, {
      requestId: 1,
      type: "start",
    });
    query = transitionCalendarQueryState(query, {
      requestId: 2,
      type: "start",
    });
    expect(
      transitionCalendarQueryState(query, {
        items: [SAMPLE_ITEM],
        range: { rangeEnd: "2026-06-30", rangeStart: "2026-06-01" },
        requestId: 1,
        sources: [SAMPLE_SOURCE],
        type: "succeed",
        unhydratedDocumentCount: 0,
      }),
    ).toBe(query);
    expect(
      transitionCalendarQueryState(query, {
        message: "stale error",
        requestId: 1,
        type: "fail",
      }),
    ).toBe(query);

    const ready = transitionCalendarQueryState(query, {
      items: [SAMPLE_ITEM],
      range: { rangeEnd: "2026-06-30", rangeStart: "2026-06-01" },
      requestId: 2,
      sources: [SAMPLE_SOURCE],
      type: "succeed",
      unhydratedDocumentCount: 2,
    });
    expect(ready.status).toBe("ready");
    expect(ready.sourcesAuthoritative).toBe(true);
    expect(ready.sources).toEqual([SAMPLE_SOURCE]);
    expect(ready.items).toEqual([SAMPLE_ITEM]);
    expect(ready.loadedRange).toEqual({
      rangeEnd: "2026-06-30",
      rangeStart: "2026-06-01",
    });
    expect(ready.unhydratedDocumentCount).toBe(2);

    const failed = transitionCalendarQueryState(ready, {
      message: "query failed",
      requestId: 2,
      type: "fail",
    });
    expect(failed.status).toBe("error");
    expect(failed.sourcesAuthoritative).toBe(false);
    if (failed.status === "error") {
      expect(failed.message).toBe("query failed");
      expect(failed.loadedRange).toEqual({
        rangeEnd: "2026-06-30",
        rangeStart: "2026-06-01",
      });
    }

    const reset = transitionCalendarQueryState(ready, {
      requestId: 3,
      type: "reset",
    });
    expect(reset).toEqual({
      items: [],
      loadedRange: null,
      requestId: 3,
      sources: [],
      sourcesAuthoritative: false,
      status: "loading",
      unhydratedDocumentCount: 0,
    });
  });

  test("reuses unchanged sources, items, and range references across background refreshes", () => {
    const start1 = transitionCalendarQueryState(INITIAL_CALENDAR_QUERY_STATE, {
      requestId: 1,
      type: "start",
    });
    const ready1 = transitionCalendarQueryState(start1, {
      items: [SAMPLE_ITEM],
      range: { rangeEnd: "2026-06-30", rangeStart: "2026-06-01" },
      requestId: 1,
      sources: [SAMPLE_SOURCE],
      type: "succeed",
      unhydratedDocumentCount: 0,
    });

    const start2 = transitionCalendarQueryState(ready1, {
      requestId: 2,
      type: "start",
    });
    const ready2 = transitionCalendarQueryState(start2, {
      items: [{ ...SAMPLE_ITEM, exdates: [...SAMPLE_ITEM.exdates] }],
      range: { rangeEnd: "2026-06-30", rangeStart: "2026-06-01" },
      requestId: 2,
      sources: [{ ...SAMPLE_SOURCE }],
      type: "succeed",
      unhydratedDocumentCount: 0,
    });
    expect(ready2.sources).toBe(ready1.sources);
    expect(ready2.items).toBe(ready1.items);
    expect(ready2.loadedRange).toBe(ready1.loadedRange);

    const start3 = transitionCalendarQueryState(ready2, {
      requestId: 3,
      type: "start",
    });
    const ready3 = transitionCalendarQueryState(start3, {
      items: [{ ...SAMPLE_ITEM, title: "Updated Standup" }],
      range: { rangeEnd: "2026-06-30", rangeStart: "2026-06-01" },
      requestId: 3,
      sources: [{ ...SAMPLE_SOURCE }],
      type: "succeed",
      unhydratedDocumentCount: 0,
    });
    expect(ready3.sources).toBe(ready2.sources);
    expect(ready3.items).not.toBe(ready2.items);
    expect(ready3.items[0]?.title).toBe("Updated Standup");
  });
});
