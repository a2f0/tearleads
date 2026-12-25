import { describe, expect, test } from "bun:test";
import { CALENDAR_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/calendar/calendarDocumentDefinition";
import {
  type CalendarEventRecord,
  calendarEventDraftToRowFields,
  compareCalendarEvents,
  createEmptyCalendarEventDraft,
  diffCalendarEventRowFields,
  readCalendarEventFromRow,
  validateCalendarEventDraft,
} from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import {
  extractDocumentCalendarWithRust,
  extractDocumentSearchWithRust,
  projectDocumentWithRust,
} from "@tearleads/app-domain/rust-document-projector-test-utils";
import {
  initialCalendarDocumentViewState,
  transitionCalendarDocumentView,
} from "./calendarDocumentMachine";
import { formatCalendarEventSchedule } from "./calendarEventFormat";

function makeRecord(
  id: string,
  overrides: Partial<CalendarEventRecord>,
): CalendarEventRecord {
  return {
    ...createEmptyCalendarEventDraft("2026-07-10"),
    id,
    title: "Event",
    ...overrides,
  };
}

describe("calendarDocumentProjectorDefinition", () => {
  test("projects calendar metadata, search text, and calendar items", () => {
    const rows = [
      {
        fields: calendarEventDraftToRowFields({
          allDay: false,
          endDate: "2026-07-04",
          endTime: "11:30",
          exdates: ["2026-07-11"],
          location: "Park",
          notes: "Bring water",
          repeat: "weekly",
          repeatInterval: 1,
          repeatUntil: "2026-08-01",
          startDate: "2026-07-04",
          startTime: "10:00",
          timeZone: "",
          title: "Saturday Run",
        }),
        id: "row-1",
      },
    ];

    const projection = projectDocumentWithRust({
      documentKind: CALENDAR_DOCUMENT_KIND,
      rows,
      structuredFields: {
        calendarName: "Family",
        color: "green",
        description: "Shared household schedule",
        timeZone: "America/New_York",
      },
      text: "",
    });
    expect(projection.title).toBe("Family");
    expect(projection.fieldValidationIssues).toEqual([]);

    const search = extractDocumentSearchWithRust({
      attachments: [],
      documentKind: CALENDAR_DOCUMENT_KIND,
      rows,
      structuredFields: projection.structuredFields,
      text: "",
      title: projection.title,
    });
    expect(search.structuredText).toContain("Family");
    expect(search.structuredText).toContain("Saturday Run");
    expect(search.structuredText).toContain("Park");

    const extracted = extractDocumentCalendarWithRust({
      documentKind: CALENDAR_DOCUMENT_KIND,
      rows,
      structuredFields: projection.structuredFields,
      title: projection.title,
    });
    expect(extracted.source).toEqual({
      color: "green",
      description: "Shared household schedule",
      timeZone: "America/New_York",
    });
    expect(extracted.items).toEqual([
      {
        allDay: false,
        category: "event",
        endDate: "2026-07-04",
        endTime: "11:30",
        exdates: ["2026-07-11"],
        itemKey: "event:row-1",
        location: "Park",
        notes: "Bring water",
        repeat: "weekly",
        repeatInterval: 1,
        repeatUntil: "2026-08-01",
        rowId: "row-1",
        startDate: "2026-07-04",
        startTime: "10:00",
        timeZone: "America/New_York",
        title: "Saturday Run",
      },
    ]);
  });

  test("reports validation issues for invalid metadata and row fields", () => {
    const projection = projectDocumentWithRust({
      documentKind: CALENDAR_DOCUMENT_KIND,
      rows: [
        {
          fields: {
            endDate: "2026-07-01",
            endTime: "25:99",
            exdates: "2026-07-08,not-a-date",
            repeat: "quarterly",
            repeatInterval: "0",
            repeatUntil: "not-a-date",
            startDate: "2026-07-05",
            startTime: "9:00",
          },
          id: "bad-1",
        },
        {
          fields: { startDate: "" },
          id: "bad-2",
        },
      ],
      structuredFields: {
        calendarName: "",
        color: "chartreuse",
        timeZone: "Mars/Olympus",
      },
      text: "",
    });
    expect(projection.title).toBe("Untitled calendar");
    const fields = projection.fieldValidationIssues.map((issue) => issue.field);
    expect(fields).toContain("color");
    expect(fields).toContain("timeZone");
    expect(fields).toContain("rows[0].endDate");
    expect(fields).toContain("rows[0].startTime");
    expect(fields).toContain("rows[0].endTime");
    expect(fields).toContain("rows[0].repeat");
    expect(fields).toContain("rows[0].repeatInterval");
    expect(fields).toContain("rows[0].repeatUntil");
    expect(fields).toContain("rows[0].exdates");
    expect(fields).toContain("rows[1].startDate");

    // Invalid IANA time zones project as null so consumers never crash.
    const extracted = extractDocumentCalendarWithRust({
      documentKind: CALENDAR_DOCUMENT_KIND,
      rows: [
        {
          fields: {
            startDate: "2026-07-05",
            timeZone: "Not/A_Zone",
            title: "Bad TZ",
          },
          id: "tz-1",
        },
      ],
      structuredFields: { timeZone: "Mars/Olympus" },
      title: "Untitled calendar",
    });
    expect(extracted.source?.timeZone).toBeNull();
    expect(extracted.items[0]?.timeZone).toBeNull();
  });

  test("validates event drafts, diffs only changed cells, and sorts events deterministically", () => {
    const empty = createEmptyCalendarEventDraft("2026-07-10");
    expect(validateCalendarEventDraft(empty)).toBe("Enter an event title.");

    const timed = {
      ...empty,
      allDay: false,
      endTime: "08:00",
      startTime: "09:00",
      title: "Standup",
    };
    expect(validateCalendarEventDraft(timed)).toBe(
      "End time must be on or after the start time.",
    );

    const valid = { ...timed, endTime: "09:30" };
    expect(validateCalendarEventDraft(valid)).toBeNull();
    expect(
      validateCalendarEventDraft({
        ...valid,
        repeat: "weekly",
        repeatInterval: 1000,
      }),
    ).toBe("Repeat interval must be a whole number between 1 and 999.");

    const row = { fields: calendarEventDraftToRowFields(valid), id: "ev-1" };
    expect(readCalendarEventFromRow(row)).toEqual({ ...valid, id: "ev-1" });
    expect(
      diffCalendarEventRowFields(valid, { ...valid, location: "Room B" }),
    ).toEqual({ location: "Room B" });
    expect(diffCalendarEventRowFields(valid, valid)).toEqual({});

    const unsorted = [
      makeRecord("e-empty", { startDate: "", title: "Undated" }),
      makeRecord("e-timed-b", {
        allDay: false,
        startDate: "2026-07-10",
        startTime: "11:00",
        title: "Lunch",
      }),
      makeRecord("e-timed-a", {
        allDay: false,
        startDate: "2026-07-10",
        startTime: "09:00",
        title: "Standup",
      }),
      makeRecord("e-allday-z", { startDate: "2026-07-10", title: "Holiday" }),
      makeRecord("e-allday-a", { startDate: "2026-07-10", title: "Birthday" }),
      makeRecord("e-earlier", { startDate: "2026-07-01", title: "Kickoff" }),
    ];
    expect(unsorted.sort(compareCalendarEvents).map((item) => item.id)).toEqual(
      [
        "e-earlier",
        "e-allday-a",
        "e-allday-z",
        "e-timed-a",
        "e-timed-b",
        "e-empty",
      ],
    );
  });

  test("formats event schedules including next occurrence for past recurring events", () => {
    const pastYearly = makeRecord("anniv", {
      endDate: "2020-06-15",
      repeat: "yearly",
      startDate: "2020-06-15",
      title: "Anniversary",
    });
    expect(formatCalendarEventSchedule(pastYearly, "2026-05-01")).toBe(
      "2020-06-15 · All day · Next 2026-06-15",
    );

    const triennial = makeRecord("tri", {
      endDate: "2022-06-15",
      repeat: "yearly",
      repeatInterval: 3,
      startDate: "2022-06-15",
      title: "Renewal",
    });
    expect(formatCalendarEventSchedule(triennial, "2026-05-01")).toBe(
      "2022-06-15 · All day · Next 2028-06-15",
    );

    const endedSeries = makeRecord("ended", {
      endDate: "2020-06-15",
      repeat: "yearly",
      repeatUntil: "2025-06-15",
      startDate: "2020-06-15",
      title: "Ended",
    });
    expect(formatCalendarEventSchedule(endedSeries, "2026-05-01")).toBe(
      "2020-06-15 · All day",
    );

    const multiDayTimed = makeRecord("conf", {
      allDay: false,
      endDate: "2026-08-12",
      endTime: "17:00",
      startDate: "2026-08-10",
      startTime: "09:00",
      title: "Conference",
    });
    expect(formatCalendarEventSchedule(multiDayTimed, "2026-05-01")).toBe(
      "2026-08-10 – 2026-08-12 · 09:00–17:00",
    );
  });
});

describe("calendarDocumentMachine", () => {
  test("ignores interactive events while locked or confirming delete, and restores edit on cancel", () => {
    const locked = initialCalendarDocumentViewState(false);
    expect(locked).toEqual({ status: "locked" });
    expect(
      transitionCalendarDocumentView(locked, {
        requestId: 1,
        type: "create-opened",
      }),
    ).toBe(locked);
    expect(
      transitionCalendarDocumentView(locked, {
        eventId: "e1",
        requestId: 1,
        type: "edit-opened",
      }),
    ).toBe(locked);

    const editing = { eventId: "e1", requestId: 4, status: "editing" } as const;
    const confirming = transitionCalendarDocumentView(editing, {
      eventId: "e1",
      type: "delete-requested",
    });
    expect(confirming).toEqual({
      eventId: "e1",
      returnRequestId: 4,
      status: "confirming-delete",
    });
    expect(
      transitionCalendarDocumentView(confirming, {
        requestId: 5,
        type: "create-opened",
      }),
    ).toBe(confirming);
    expect(
      transitionCalendarDocumentView(confirming, {
        eventId: "e2",
        requestId: 5,
        type: "edit-opened",
      }),
    ).toBe(confirming);
    expect(
      transitionCalendarDocumentView(confirming, { type: "delete-cancelled" }),
    ).toEqual(editing);
    // Stale delete completion for another event must not close e1's dialog.
    expect(
      transitionCalendarDocumentView(confirming, {
        eventId: "other",
        type: "delete-confirmed",
      }),
    ).toBe(confirming);
    expect(
      transitionCalendarDocumentView(confirming, {
        eventId: "e1",
        type: "delete-confirmed",
      }),
    ).toEqual({ status: "browsing" });
  });

  test("rejects stale save completions even when reopened on the same mode or event", () => {
    // create(1) -> edit(B, 2) -> create(3) -> stale create-saved(1)
    let state = transitionCalendarDocumentView(
      initialCalendarDocumentViewState(true),
      { requestId: 1, type: "create-opened" },
    );
    state = transitionCalendarDocumentView(state, {
      eventId: "b",
      requestId: 2,
      type: "edit-opened",
    });
    state = transitionCalendarDocumentView(state, {
      requestId: 3,
      type: "create-opened",
    });
    expect(
      transitionCalendarDocumentView(state, {
        requestId: 1,
        type: "create-saved",
      }),
    ).toBe(state);
    expect(
      transitionCalendarDocumentView(state, {
        requestId: 3,
        type: "create-saved",
      }),
    ).toEqual({ status: "browsing" });

    // edit(A, 1) -> edit(B, 2) -> edit(A, 3) -> stale edit-saved(A, 1)
    let editState = transitionCalendarDocumentView(
      initialCalendarDocumentViewState(true),
      { eventId: "a", requestId: 1, type: "edit-opened" },
    );
    editState = transitionCalendarDocumentView(editState, {
      eventId: "b",
      requestId: 2,
      type: "edit-opened",
    });
    editState = transitionCalendarDocumentView(editState, {
      eventId: "a",
      requestId: 3,
      type: "edit-opened",
    });
    expect(
      transitionCalendarDocumentView(editState, {
        eventId: "a",
        requestId: 1,
        type: "edit-saved",
      }),
    ).toBe(editState);
    expect(
      transitionCalendarDocumentView(editState, {
        eventId: "a",
        requestId: 3,
        type: "edit-saved",
      }),
    ).toEqual({ status: "browsing" });
  });

  test("handles editor-closed, peer deletion, and losing write access", () => {
    let state = transitionCalendarDocumentView(
      initialCalendarDocumentViewState(true),
      { requestId: 1, type: "create-opened" },
    );
    state = transitionCalendarDocumentView(state, { type: "editor-closed" });
    expect(state).toEqual({ status: "browsing" });

    state = transitionCalendarDocumentView(state, {
      eventId: "e1",
      requestId: 2,
      type: "edit-opened",
    });
    state = transitionCalendarDocumentView(state, {
      eventIds: new Set(["e2"]),
      type: "events-changed",
    });
    expect(state).toEqual({ status: "browsing" });

    state = transitionCalendarDocumentView(state, {
      canWrite: false,
      type: "write-access-changed",
    });
    expect(state).toEqual({ status: "locked" });
  });
});
