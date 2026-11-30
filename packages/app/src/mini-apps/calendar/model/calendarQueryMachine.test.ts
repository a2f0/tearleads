import { describe, expect, test } from "bun:test";
import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";
import {
  INITIAL_CALENDAR_BACKFILL_STATE,
  transitionCalendarBackfillState,
} from "./calendarBackfillMachine";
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

describe("calendarBackfillMachine and calendarQueryMachine", () => {
  test("tracks backfill progress and rejects stale query completions by requestId", () => {
    let backfill = transitionCalendarBackfillState(
      INITIAL_CALENDAR_BACKFILL_STATE,
      { indexedCount: 2, totalCount: 5, type: "progress" },
    );
    expect(backfill).toEqual({
      indexedCount: 2,
      status: "indexing",
      totalCount: 5,
    });
    backfill = transitionCalendarBackfillState(backfill, {
      indexedCount: 5,
      totalCount: 5,
      type: "complete",
    });
    expect(backfill).toEqual({ indexedCount: 5, status: "ready" });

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
      requestId: 2,
      sources: [SAMPLE_SOURCE],
      type: "succeed",
      unhydratedDocumentCount: 2,
    });
    expect(ready.status).toBe("ready");
    expect(ready.sources).toEqual([SAMPLE_SOURCE]);
    expect(ready.items).toEqual([SAMPLE_ITEM]);
    expect(ready.unhydratedDocumentCount).toBe(2);

    const reset = transitionCalendarQueryState(ready, {
      requestId: 3,
      type: "reset",
    });
    expect(reset).toEqual({
      items: [],
      requestId: 3,
      sources: [],
      status: "loading",
      unhydratedDocumentCount: 0,
    });
  });
});
