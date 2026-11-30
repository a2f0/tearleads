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
          timeZone: "America/New_York",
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

  test("reports validation issues for invalid color, dates, times, and repeat", () => {
    const projection = calendarDocumentProjectorDefinition.project({
      documentKind: CALENDAR_DOCUMENT_KIND,
      rows: [
        {
          fields: {
            endDate: "2026-07-01",
            endTime: "25:99",
            repeat: "quarterly",
            repeatUntil: "not-a-date",
            startDate: "2026-07-05",
            startTime: "9:00",
          },
          id: "bad-1",
        },
      ],
      structuredFields: {
        calendarName: "",
        color: "chartreuse",
      },
      text: "",
    });
    expect(projection.title).toBe("Untitled calendar");
    const fields = projection.fieldValidationIssues.map((issue) => issue.field);
    expect(fields).toContain("color");
    expect(fields).toContain("rows[0].endDate");
    expect(fields).toContain("rows[0].startTime");
    expect(fields).toContain("rows[0].endTime");
    expect(fields).toContain("rows[0].repeat");
    expect(fields).toContain("rows[0].repeatUntil");
  });

  test("validates event drafts and round-trips rows cleanly", () => {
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
  });
});

describe("calendarDocumentMachine", () => {
  test("enforces exclusive create/edit/delete states and closes stale targets", () => {
    let state = initialCalendarDocumentViewState(false);
    expect(state).toEqual({ status: "locked" });

    state = transitionCalendarDocumentView(state, { type: "create-opened" });
    expect(state).toEqual({ status: "locked" });

    state = transitionCalendarDocumentView(state, {
      canWrite: true,
      type: "write-access-changed",
    });
    expect(state).toEqual({ status: "browsing" });

    state = transitionCalendarDocumentView(state, { type: "create-opened" });
    expect(state).toEqual({ status: "creating" });

    state = transitionCalendarDocumentView(state, {
      eventId: "e1",
      type: "edit-opened",
    });
    expect(state).toEqual({ eventId: "e1", status: "editing" });

    state = transitionCalendarDocumentView(state, {
      eventId: "e1",
      type: "delete-requested",
    });
    expect(state).toEqual({ eventId: "e1", status: "confirming-delete" });

    // Peer deleted the event while confirm dialog was open.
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
