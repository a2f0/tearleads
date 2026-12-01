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

describe("calendarBackfillMachine", () => {
  test("handles progress, ready shortcut when total <= indexed, fail, and reset", () => {
    expect(
      transitionCalendarBackfillState(INITIAL_CALENDAR_BACKFILL_STATE, {
        type: "reset",
      }),
    ).toBe(INITIAL_CALENDAR_BACKFILL_STATE);

    let backfill = transitionCalendarBackfillState(
      INITIAL_CALENDAR_BACKFILL_STATE,
      { indexedCount: 2, totalCount: 5, type: "progress" },
    );
    expect(backfill).toEqual({
      indexedCount: 2,
      status: "indexing",
      totalCount: 5,
    });

    // When progress reaches or exceeds totalCount, transitions straight to ready.
    expect(
      transitionCalendarBackfillState(backfill, {
        indexedCount: 5,
        totalCount: 5,
        type: "progress",
      }),
    ).toEqual({ indexedCount: 5, status: "ready" });

    backfill = transitionCalendarBackfillState(backfill, {
      message: "disk full",
      type: "fail",
    });
    expect(backfill).toEqual({ message: "disk full", status: "error" });

    backfill = transitionCalendarBackfillState(backfill, { type: "reset" });
    expect(backfill).toEqual({ status: "idle" });

    backfill = transitionCalendarBackfillState(backfill, {
      indexedCount: 5,
      totalCount: 5,
      type: "complete",
    });
    expect(backfill).toEqual({ indexedCount: 5, status: "ready" });
  });
});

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
        range: { rangeEnd: "2026-06-30", rangeStart: "2026-06-01" },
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
    expect(ready.sources).toEqual([SAMPLE_SOURCE]);
    expect(ready.items).toEqual([SAMPLE_ITEM]);
    expect(ready.loadedRange).toEqual({
      rangeEnd: "2026-06-30",
      rangeStart: "2026-06-01",
    });
    expect(ready.unhydratedDocumentCount).toBe(2);

    const failed = transitionCalendarQueryState(ready, {
      message: "query failed",
      range: { rangeEnd: "2026-07-31", rangeStart: "2026-07-01" },
      requestId: 2,
      type: "fail",
    });
    expect(failed.status).toBe("error");
    if (failed.status === "error") {
      expect(failed.message).toBe("query failed");
      expect(failed.failedRange).toEqual({
        rangeEnd: "2026-07-31",
        rangeStart: "2026-07-01",
      });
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
      status: "loading",
      unhydratedDocumentCount: 0,
    });
  });
});
