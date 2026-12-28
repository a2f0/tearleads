import { describe, expect, test } from "bun:test";
import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";
import {
  canEditCalendarItem,
  findReadOnlyEditedEvent,
  INITIAL_CALENDAR_MODAL_STATE,
  isCalendarModalOpenEvent,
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
  test("reconciles editing-event on source permission loss or removal", () => {
    const editing = transitionCalendarModal(INITIAL_CALENDAR_MODAL_STATE, {
      item: EVENT_ITEM,
      occurrenceDate: "2026-06-10",
      source: WRITABLE_SOURCE,
      type: "open-edit-event",
    });
    expect(editing).toEqual({
      item: EVENT_ITEM,
      occurrenceDate: "2026-06-10",
      phase: { status: "form" },
      source: WRITABLE_SOURCE,
      status: "editing-event",
    });

    const downgraded = transitionCalendarModal(editing, {
      sourcesByLocalId: new Map([
        ["cal-1", { ...WRITABLE_SOURCE, canWrite: false }],
      ]),
      type: "sources-changed",
    });
    expect(downgraded).toEqual({ status: "closed" });

    const closed = transitionCalendarModal(editing, {
      sourcesByLocalId: new Map(),
      type: "sources-changed",
    });
    expect(closed).toEqual({ status: "closed" });
  });

  test("only a writable calendar's own events are edited", () => {
    const vaultItem: CalendarItemRow = {
      ...EVENT_ITEM,
      category: "expiration",
      rowId: null,
    };
    expect(canEditCalendarItem(EVENT_ITEM, WRITABLE_SOURCE)).toBe(true);
    expect(canEditCalendarItem(EVENT_ITEM, READONLY_SOURCE)).toBe(false);
    expect(canEditCalendarItem(EVENT_ITEM, null)).toBe(false);
    expect(canEditCalendarItem(vaultItem, WRITABLE_SOURCE)).toBe(false);
    expect(
      transitionCalendarModal(INITIAL_CALENDAR_MODAL_STATE, {
        item: vaultItem,
        occurrenceDate: "2026-06-10",
        source: WRITABLE_SOURCE,
        type: "open-edit-event",
      }),
    ).toBe(INITIAL_CALENDAR_MODAL_STATE);
  });

  test("finds the edited event whose calendar became read-only", () => {
    const editing = transitionCalendarModal(INITIAL_CALENDAR_MODAL_STATE, {
      item: EVENT_ITEM,
      occurrenceDate: "2026-06-10",
      source: WRITABLE_SOURCE,
      type: "open-edit-event",
    });
    const readOnly = new Map([
      ["cal-1", { ...WRITABLE_SOURCE, canWrite: false }],
    ]);
    expect(findReadOnlyEditedEvent(editing, readOnly)).toBe(
      editing as ReturnType<typeof findReadOnlyEditedEvent>,
    );
    expect(findReadOnlyEditedEvent(editing, new Map())).toBeNull();
    expect(
      findReadOnlyEditedEvent(editing, new Map([["cal-1", WRITABLE_SOURCE]])),
    ).toBeNull();
    // A save on its way settles first.
    const saving = transitionCalendarModal(editing, {
      opId: 1,
      type: "begin-save",
    });
    expect(findReadOnlyEditedEvent(saving, readOnly)).toBeNull();
    expect(
      findReadOnlyEditedEvent(INITIAL_CALENDAR_MODAL_STATE, readOnly),
    ).toBeNull();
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
      phase: { status: "form" },
      source: WRITABLE_SOURCE,
      status: "editing-calendar",
    });

    const updatedSource = { ...WRITABLE_SOURCE, title: "Renamed" };
    expect(
      transitionCalendarModal(editCal, {
        sourcesByLocalId: new Map([["cal-1", updatedSource]]),
        type: "sources-changed",
      }),
    ).toEqual({
      phase: { status: "form" },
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
      dateIso: "2026-06-10",
      startTime: "09:00",
      type: "open-create-event",
    });
    expect(createEvent).toEqual({
      dateIso: "2026-06-10",
      phase: { status: "form" },
      startTime: "09:00",
      status: "creating-event",
    });

    expect(
      transitionCalendarModal(createEvent, {
        sourcesByLocalId: new Map([["cal-1", WRITABLE_SOURCE]]),
        type: "sources-changed",
      }),
    ).toBe(createEvent);

    expect(
      transitionCalendarModal(createEvent, {
        sourcesByLocalId: new Map([["cal-ro", READONLY_SOURCE]]),
        type: "sources-changed",
      }),
    ).toEqual({ status: "closed" });
  });

  test("tags saving and deleting phases by opId, ignores stale completions, and blocks dismissal while busy", () => {
    let state = transitionCalendarModal(INITIAL_CALENDAR_MODAL_STATE, {
      item: EVENT_ITEM,
      occurrenceDate: "2026-06-10",
      source: WRITABLE_SOURCE,
      type: "open-edit-event",
    });
    state = transitionCalendarModal(state, { opId: 1, type: "begin-save" });
    expect(state.status === "editing-event" && state.phase).toEqual({
      opId: 1,
      status: "saving",
    });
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
    // Stale opId completions are ignored.
    expect(
      transitionCalendarModal(state, { opId: 99, type: "save-succeeded" }),
    ).toBe(state);
    expect(
      transitionCalendarModal(state, { opId: 99, type: "save-failed" }),
    ).toBe(state);

    // Matching opId settles cleanly on failure or success.
    expect(
      transitionCalendarModal(state, { opId: 1, type: "save-succeeded" }),
    ).toEqual({ status: "closed" });
    state = transitionCalendarModal(state, { opId: 1, type: "save-failed" });
    expect(state.status === "editing-event" && state.phase).toEqual({
      status: "form",
    });

    state = transitionCalendarModal(state, { type: "confirm-delete" });
    expect(state.status === "editing-event" && state.phase).toEqual({
      status: "confirming-delete",
    });
    state = transitionCalendarModal(state, { type: "cancel-delete" });
    expect(state.status === "editing-event" && state.phase).toEqual({
      status: "form",
    });

    state = transitionCalendarModal(state, { type: "confirm-delete" });
    state = transitionCalendarModal(state, { opId: 2, type: "begin-delete" });
    expect(state.status === "editing-event" && state.phase).toEqual({
      opId: 2,
      status: "deleting",
    });
    expect(transitionCalendarModal(state, { type: "close" })).toBe(state);
    expect(
      transitionCalendarModal(state, { opId: 1, type: "delete-succeeded" }),
    ).toBe(state);
    expect(
      transitionCalendarModal(state, { opId: 1, type: "delete-failed" }),
    ).toBe(state);

    const retry = transitionCalendarModal(state, {
      opId: 2,
      type: "delete-failed",
    });
    expect(retry.status === "editing-event" && retry.phase).toEqual({
      status: "confirming-delete",
    });
    expect(
      transitionCalendarModal(state, { opId: 2, type: "delete-succeeded" }),
    ).toEqual({ status: "closed" });
  });

  test("handles open-import-ics modal lifecycle and busy guards", () => {
    let state = transitionCalendarModal(INITIAL_CALENDAR_MODAL_STATE, {
      type: "open-import-ics",
    });
    expect(state).toEqual({
      phase: { status: "form" },
      status: "importing-ics",
    });

    state = transitionCalendarModal(state, { opId: 7, type: "begin-save" });
    expect(state).toEqual({
      phase: { opId: 7, status: "saving" },
      status: "importing-ics",
    });
    expect(transitionCalendarModal(state, { type: "close" })).toBe(state);
    expect(
      transitionCalendarModal(state, { opId: 99, type: "save-succeeded" }),
    ).toBe(state);
    expect(
      transitionCalendarModal(state, { opId: 7, type: "save-failed" }),
    ).toEqual({ phase: { status: "form" }, status: "importing-ics" });
    expect(
      transitionCalendarModal(state, { opId: 7, type: "save-succeeded" }),
    ).toEqual({ status: "closed" });
  });

  test("identifies modal-opening events exhaustively", () => {
    expect(isCalendarModalOpenEvent({ type: "open-create-calendar" })).toBe(
      true,
    );
    expect(isCalendarModalOpenEvent({ type: "open-import-ics" })).toBe(true);
    expect(
      isCalendarModalOpenEvent({
        dateIso: "2026-06-10",
        type: "open-create-event",
      }),
    ).toBe(true);
    expect(
      isCalendarModalOpenEvent({
        source: WRITABLE_SOURCE,
        type: "open-edit-calendar",
      }),
    ).toBe(true);
    expect(
      isCalendarModalOpenEvent({
        item: EVENT_ITEM,
        occurrenceDate: "2026-06-10",
        source: WRITABLE_SOURCE,
        type: "open-edit-event",
      }),
    ).toBe(true);
    expect(isCalendarModalOpenEvent({ type: "close" })).toBe(false);
    expect(isCalendarModalOpenEvent({ opId: 1, type: "begin-save" })).toBe(
      false,
    );
    expect(
      isCalendarModalOpenEvent({
        sourcesByLocalId: new Map(),
        type: "sources-changed",
      }),
    ).toBe(false);
  });
});
