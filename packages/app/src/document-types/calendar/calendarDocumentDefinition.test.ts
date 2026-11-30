import { describe, expect, test } from "bun:test";
import {
  CALENDAR_DOCUMENT_KIND,
  calendarDocumentProjectorDefinition,
} from "./calendarDocumentDefinition";
import {
  initialCalendarDocumentViewState,
  transitionCalendarDocumentView,
} from "./calendarDocumentMachine";
import {
  calendarEventDraftToRowFields,
  createEmptyCalendarEventDraft,
  diffCalendarEventRowFields,
  readCalendarEventFromRow,
  validateCalendarEventDraft,
} from "./calendarEventFields";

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

    const projection = calendarDocumentProjectorDefinition.project({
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

    const search = calendarDocumentProjectorDefinition.extractSearchText({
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

    const extracted = calendarDocumentProjectorDefinition.extractCalendarItems({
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
    const projection = calendarDocumentProjectorDefinition.project({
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
  });

  test("validates event drafts, diffs only changed cells, and round-trips rows", () => {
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
    const row = {
      fields: calendarEventDraftToRowFields(valid),
      id: "ev-1",
    };
    expect(readCalendarEventFromRow(row)).toEqual({ ...valid, id: "ev-1" });

    const edited = { ...valid, location: "Room B" };
    expect(diffCalendarEventRowFields(valid, edited)).toEqual({
      location: "Room B",
    });
    expect(diffCalendarEventRowFields(valid, valid)).toEqual({});
  });
});

describe("calendarDocumentMachine", () => {
  test("ignores interactive events while locked or confirming delete", () => {
    const locked = initialCalendarDocumentViewState(false);
    expect(locked).toEqual({ status: "locked" });
    expect(
      transitionCalendarDocumentView(locked, { type: "create-opened" }),
    ).toBe(locked);
    expect(
      transitionCalendarDocumentView(locked, {
        eventId: "e1",
        type: "edit-opened",
      }),
    ).toBe(locked);

    const confirming = transitionCalendarDocumentView(
      { eventId: "e1", status: "editing" },
      { eventId: "e1", type: "delete-requested" },
    );
    expect(confirming).toEqual({ eventId: "e1", status: "confirming-delete" });
    expect(
      transitionCalendarDocumentView(confirming, { type: "create-opened" }),
    ).toBe(confirming);
    expect(
      transitionCalendarDocumentView(confirming, {
        eventId: "e2",
        type: "edit-opened",
      }),
    ).toBe(confirming);
    expect(
      transitionCalendarDocumentView(confirming, {
        type: "confirmation-settled",
      }),
    ).toEqual({ status: "browsing" });
  });

  test("prevents stale create-saved and edit-saved completions from closing another editor", () => {
    const editingA = transitionCalendarDocumentView(
      initialCalendarDocumentViewState(true),
      { eventId: "a", type: "edit-opened" },
    );
    // User switches to editing B while A's save is still in flight.
    const editingB = transitionCalendarDocumentView(editingA, {
      eventId: "b",
      type: "edit-opened",
    });
    expect(
      transitionCalendarDocumentView(editingB, {
        eventId: "a",
        type: "edit-saved",
      }),
    ).toBe(editingB);
    expect(
      transitionCalendarDocumentView(editingB, { type: "create-saved" }),
    ).toBe(editingB);
    // Only matching B completion closes editing B.
    expect(
      transitionCalendarDocumentView(editingB, {
        eventId: "b",
        type: "edit-saved",
      }),
    ).toEqual({ status: "browsing" });
  });

  test("handles editor-closed, peer deletion, and losing write access", () => {
    let state = transitionCalendarDocumentView(
      initialCalendarDocumentViewState(true),
      { type: "create-opened" },
    );
    expect(state).toEqual({ status: "creating" });
    expect(
      transitionCalendarDocumentView(state, { type: "create-saved" }),
    ).toEqual({ status: "browsing" });
    state = transitionCalendarDocumentView(state, { type: "editor-closed" });
    expect(state).toEqual({ status: "browsing" });

    state = transitionCalendarDocumentView(state, {
      eventId: "e1",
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
