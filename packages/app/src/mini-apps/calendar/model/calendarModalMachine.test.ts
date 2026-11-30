import { describe, expect, test } from "bun:test";
import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";
import {
  INITIAL_CALENDAR_BACKFILL_STATE,
  INITIAL_CALENDAR_QUERY_STATE,
  transitionCalendarBackfillState,
  transitionCalendarQueryState,
} from "./calendarBackfillMachine";
import {
  INITIAL_CALENDAR_MODAL_STATE,
  transitionCalendarModal,
} from "./calendarModalMachine";

const WRITABLE_SOURCE: CalendarSourceRow = {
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

const READONLY_SOURCE: CalendarSourceRow = {
  ...WRITABLE_SOURCE,
  canWrite: false,
  localId: "cal-ro",
  title: "Team Shared",
};

const EVENT_ITEM: CalendarItemRow = {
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

describe("calendarModalMachine", () => {
  test("opens editable events for writable calendars and read-only view for overlays or read-only sources", () => {
    const editing = transitionCalendarModal(INITIAL_CALENDAR_MODAL_STATE, {
      item: EVENT_ITEM,
      occurrenceDate: "2026-06-10",
      source: WRITABLE_SOURCE,
      type: "open-item",
    });
    expect(editing.status).toBe("editing-event");

    // Losing write access downgrades editing-event to viewing-item cleanly.
    const downgraded = transitionCalendarModal(editing, {
      sourcesByLocalId: new Map([
        ["cal-1", { ...WRITABLE_SOURCE, canWrite: false }],
      ]),
      type: "sources-changed",
    });
    expect(downgraded.status).toBe("viewing-item");

    // Deleting the backing calendar closes an open edit modal.
    const closed = transitionCalendarModal(editing, {
      sourcesByLocalId: new Map(),
      type: "sources-changed",
    });
    expect(closed).toEqual({ status: "closed" });

    // Vault overlays always open viewing-item.
    const vaultView = transitionCalendarModal(INITIAL_CALENDAR_MODAL_STATE, {
      item: { ...EVENT_ITEM, category: "expiration", rowId: null },
      occurrenceDate: "2026-06-10",
      source: null,
      type: "open-item",
    });
    expect(vaultView.status).toBe("viewing-item");

    // Opening edit-calendar on a read-only source is ignored.
    expect(
      transitionCalendarModal(INITIAL_CALENDAR_MODAL_STATE, {
        source: READONLY_SOURCE,
        type: "open-edit-calendar",
      }),
    ).toBe(INITIAL_CALENDAR_MODAL_STATE);
  });
});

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
    // Stale response for request 1 is ignored.
    expect(
      transitionCalendarQueryState(query, {
        items: [EVENT_ITEM],
        requestId: 1,
        sources: [WRITABLE_SOURCE],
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
    // Current response for request 2 lands cleanly.
    const ready = transitionCalendarQueryState(query, {
      items: [EVENT_ITEM],
      requestId: 2,
      sources: [WRITABLE_SOURCE],
      type: "succeed",
      unhydratedDocumentCount: 0,
    });
    expect(ready.status).toBe("ready");
    expect(ready.sources).toEqual([WRITABLE_SOURCE]);
    expect(ready.items).toEqual([EVENT_ITEM]);

    // Resetting on scope change clears prior identity data and advances requestId.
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
