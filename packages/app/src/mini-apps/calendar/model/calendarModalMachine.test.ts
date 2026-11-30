import { describe, expect, test } from "bun:test";
import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";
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

const SECOND_WRITABLE_SOURCE: CalendarSourceRow = {
  ...WRITABLE_SOURCE,
  localId: "cal-2",
  title: "Work",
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
  test("reconciles editing-event on source permission loss or removal", () => {
    const editing = transitionCalendarModal(INITIAL_CALENDAR_MODAL_STATE, {
      item: EVENT_ITEM,
      occurrenceDate: "2026-06-10",
      source: WRITABLE_SOURCE,
      type: "open-item",
    });
    expect(editing).toEqual({
      item: EVENT_ITEM,
      occurrenceDate: "2026-06-10",
      phase: "form",
      source: WRITABLE_SOURCE,
      status: "editing-event",
    });

    const downgraded = transitionCalendarModal(editing, {
      sourcesByLocalId: new Map([
        ["cal-1", { ...WRITABLE_SOURCE, canWrite: false }],
      ]),
      type: "sources-changed",
    });
    expect(downgraded.status).toBe("viewing-item");

    const closed = transitionCalendarModal(editing, {
      sourcesByLocalId: new Map(),
      type: "sources-changed",
    });
    expect(closed).toEqual({ status: "closed" });

    const vaultView = transitionCalendarModal(INITIAL_CALENDAR_MODAL_STATE, {
      item: { ...EVENT_ITEM, category: "expiration", rowId: null },
      occurrenceDate: "2026-06-10",
      source: null,
      type: "open-item",
    });
    expect(vaultView.status).toBe("viewing-item");
  });

  test("reconciles editing-calendar and creating-event on sources-changed", () => {
    expect(
      transitionCalendarModal(INITIAL_CALENDAR_MODAL_STATE, {
        source: READONLY_SOURCE,
        type: "open-edit-calendar",
      }),
    ).toBe(INITIAL_CALENDAR_MODAL_STATE);

    const editCal = transitionCalendarModal(INITIAL_CALENDAR_MODAL_STATE, {
      source: WRITABLE_SOURCE,
      type: "open-edit-calendar",
    });
    expect(editCal).toEqual({
      phase: "form",
      source: WRITABLE_SOURCE,
      status: "editing-calendar",
    });

    const updatedSource = { ...WRITABLE_SOURCE, title: "Renamed" };
    const refreshed = transitionCalendarModal(editCal, {
      sourcesByLocalId: new Map([["cal-1", updatedSource]]),
      type: "sources-changed",
    });
    expect(refreshed).toEqual({
      phase: "form",
      source: updatedSource,
      status: "editing-calendar",
    });

    expect(
      transitionCalendarModal(editCal, {
        sourcesByLocalId: new Map([
          ["cal-1", { ...WRITABLE_SOURCE, canWrite: false }],
        ]),
        type: "sources-changed",
      }),
    ).toEqual({ status: "closed" });

    expect(
      transitionCalendarModal(editCal, {
        sourcesByLocalId: new Map(),
        type: "sources-changed",
      }),
    ).toEqual({ status: "closed" });

    const createEvent = transitionCalendarModal(INITIAL_CALENDAR_MODAL_STATE, {
      calendarLocalId: "cal-1",
      dateIso: "2026-06-10",
      startTime: "09:00",
      type: "open-create-event",
    });
    expect(createEvent).toEqual({
      calendarLocalId: "cal-1",
      dateIso: "2026-06-10",
      phase: "form",
      startTime: "09:00",
      status: "creating-event",
    });

    // When cal-1 becomes read-only but cal-2 is writable, modal stays open and
    // clears the stale preferred calendarLocalId.
    const clearedPreferred = transitionCalendarModal(createEvent, {
      sourcesByLocalId: new Map([
        ["cal-1", { ...WRITABLE_SOURCE, canWrite: false }],
        ["cal-2", SECOND_WRITABLE_SOURCE],
      ]),
      type: "sources-changed",
    });
    expect(clearedPreferred).toEqual({
      calendarLocalId: null,
      dateIso: "2026-06-10",
      phase: "form",
      startTime: "09:00",
      status: "creating-event",
    });

    // When no writable calendars remain, creating-event closes cleanly.
    expect(
      transitionCalendarModal(createEvent, {
        sourcesByLocalId: new Map([["cal-ro", READONLY_SOURCE]]),
        type: "sources-changed",
      }),
    ).toEqual({ status: "closed" });
  });

  test("tracks saving and deleting phases and blocks dismissal while busy", () => {
    let state = transitionCalendarModal(INITIAL_CALENDAR_MODAL_STATE, {
      item: EVENT_ITEM,
      occurrenceDate: "2026-06-10",
      source: WRITABLE_SOURCE,
      type: "open-item",
    });
    state = transitionCalendarModal(state, { type: "begin-save" });
    expect(state.status === "editing-event" && state.phase).toBe("saving");
    // Unforced close, open-*, and sources-changed are blocked while saving.
    expect(transitionCalendarModal(state, { type: "close" })).toBe(state);
    expect(
      transitionCalendarModal(state, { type: "open-create-calendar" }),
    ).toBe(state);
    expect(
      transitionCalendarModal(state, {
        sourcesByLocalId: new Map(),
        type: "sources-changed",
      }),
    ).toBe(state);

    state = transitionCalendarModal(state, { type: "save-failed" });
    expect(state.status === "editing-event" && state.phase).toBe("form");

    state = transitionCalendarModal(state, { type: "confirm-delete" });
    expect(state.status === "editing-event" && state.phase).toBe(
      "confirming-delete",
    );
    state = transitionCalendarModal(state, { type: "cancel-delete" });
    expect(state.status === "editing-event" && state.phase).toBe("form");

    state = transitionCalendarModal(state, { type: "confirm-delete" });
    state = transitionCalendarModal(state, { type: "begin-delete" });
    expect(state.status === "editing-event" && state.phase).toBe("deleting");
    expect(transitionCalendarModal(state, { type: "close" })).toBe(state);

    const retry = transitionCalendarModal(state, { type: "delete-failed" });
    expect(retry.status === "editing-event" && retry.phase).toBe(
      "confirming-delete",
    );
    expect(
      transitionCalendarModal(state, { force: true, type: "close" }),
    ).toEqual({ status: "closed" });
  });
});
