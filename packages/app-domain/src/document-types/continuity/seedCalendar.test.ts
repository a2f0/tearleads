import { expect, test } from "bun:test";
import { projectStoredDocumentState } from "@tearleads/client-sdk";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "../projectors";
import { seedDigest } from "./continuityAssets";
import {
  resolveSeedCalendarDate,
  resolveSeedCalendarDocument,
} from "./seedCalendar";
import type { SeedCalendar } from "./seedTypes";

function continuitySeedTag(
  document: ReturnType<typeof resolveSeedCalendarDocument>,
) {
  return seedDigest(
    JSON.stringify([document.relativeDates?.seedTagBasis ?? document, []]),
  );
}

test("resolveSeedCalendarDate resolves offset, monthDay, and firstWeekdayOfMonth specs", () => {
  expect(
    resolveSeedCalendarDate({ days: 0, kind: "offsetDays" }, "2026-12-01"),
  ).toBe("2026-12-01");
  expect(
    resolveSeedCalendarDate({ days: -2, kind: "offsetDays" }, "2026-12-01"),
  ).toBe("2026-11-29");
  expect(
    resolveSeedCalendarDate({ day: 13, kind: "monthDay" }, "2026-12-01"),
  ).toBe("2026-12-13");
  expect(
    resolveSeedCalendarDate(
      { day: 5, kind: "monthDay", monthOffset: 1 },
      "2026-12-01",
    ),
  ).toBe("2027-01-05");
  // Nov 2026 starts on Sunday 2026-11-01; Dec 2026 starts on Tuesday 2026-12-01.
  expect(
    resolveSeedCalendarDate(
      { kind: "firstWeekdayOfMonth", monthOffset: -1, weekday: 0 },
      "2026-12-01",
    ),
  ).toBe("2026-11-01");
  expect(
    resolveSeedCalendarDate(
      { kind: "firstWeekdayOfMonth", weekday: 6 },
      "2026-12-01",
    ),
  ).toBe("2026-12-05");
});

test("resolveSeedCalendarDocument produces a valid calendar document in the calendar time zone", () => {
  const calendar: SeedCalendar = {
    color: "teal",
    description: "Reyes and Okafor family schedule",
    events: [
      {
        allDay: false,
        endTime: "20:00",
        location: "88 Juniper Lane",
        notes: "Arroz con pollo",
        repeat: "weekly",
        start: { kind: "firstWeekdayOfMonth", monthOffset: -1, weekday: 0 },
        startTime: "17:30",
        title: "Sunday dinner",
      },
      {
        allDay: true,
        durationDays: 2,
        start: { day: 13, kind: "monthDay" },
        title: "Lake Kestrel weekend",
      },
      {
        allDay: false,
        endTime: "19:30",
        start: { days: 0, kind: "offsetDays" },
        startTime: "19:00",
        title: "Family call",
      },
    ],
    name: "Family",
    timeZone: "America/Los_Angeles",
  };

  // 2026-12-02T03:00:00Z is still 2026-12-01 19:00 in America/Los_Angeles.
  const document = resolveSeedCalendarDocument(
    calendar,
    "folder/0/calendar/0",
    {
      now: new Date("2026-12-02T03:00:00Z"),
    },
  );
  expect(document.kind).toBe("calendar");
  expect(document.fields).toEqual({
    calendarName: "Family",
    color: "teal",
    description: "Reyes and Okafor family schedule",
    timeZone: "America/Los_Angeles",
  });
  expect(document.rows).toHaveLength(3);
  expect(document.rows?.[0]).toMatchObject({
    allDay: "false",
    endDate: "2026-11-01",
    endTime: "20:00",
    repeat: "weekly",
    repeatInterval: "1",
    startDate: "2026-11-01",
    startTime: "17:30",
    title: "Sunday dinner",
  });
  expect(document.rows?.[1]).toMatchObject({
    allDay: "true",
    endDate: "2026-12-15",
    startDate: "2026-12-13",
    title: "Lake Kestrel weekend",
  });
  expect(document.rows?.[2]).toMatchObject({
    allDay: "false",
    endDate: "2026-12-01",
    startDate: "2026-12-01",
    title: "Family call",
  });

  const projected = projectStoredDocumentState(
    {
      documentKind: document.kind,
      rows: document.rows?.map((fields, index) => ({
        fields,
        id: String(index),
      })),
      structuredFields: document.fields ?? {},
      text: "",
    },
    APP_DOCUMENT_PROJECTOR_DEFINITIONS,
  );
  expect(projected.title).toBe("Family");
  expect(projected.fieldValidationIssues).toEqual([]);

  // Re-seeding on a later day changes resolved dates but keeps the same seedTag.
  const laterDay = resolveSeedCalendarDocument(
    calendar,
    "folder/0/calendar/0",
    { referenceDate: "2027-02-14" },
  );
  const { startDate: laterStart } = laterDay.rows?.[2] ?? {};
  expect(laterStart).toBe("2027-02-14");
  expect(continuitySeedTag(laterDay)).toBe(continuitySeedTag(document));
});
