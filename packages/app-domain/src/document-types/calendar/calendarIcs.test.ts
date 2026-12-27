import { describe, expect, test } from "bun:test";
import type { CalendarEventRecord } from "./calendarEventFields";
import {
  buildCalendarIcsFilename,
  parseIcsCalendar,
  serializeCalendarToIcs,
  serializeCalendarToIcsWithWarnings,
} from "./calendarIcs";

const FIXED_STAMP = new Date("2026-06-01T12:00:00.000Z");

function makeEvent(
  overrides: Partial<CalendarEventRecord> & {
    readonly id: string;
    readonly startDate: string;
    readonly title: string;
  },
): CalendarEventRecord {
  return {
    allDay: true,
    endDate: overrides.startDate,
    endTime: "",
    exdates: [],
    location: "",
    notes: "",
    repeat: "",
    repeatInterval: 1,
    repeatUntil: "",
    startTime: "",
    timeZone: "",
    ...overrides,
  };
}

describe("calendarIcs", () => {
  test("round-trips all-day, multi-day, timed, recurring, exdates, and escaped text", () => {
    const events: CalendarEventRecord[] = [
      makeEvent({
        id: "evt-1",
        location: "Main St, Suite; 2\\B",
        notes: "Line 1\nLine 2, with; escapes\\",
        startDate: "2026-07-04",
        title: "Independence Day, Party; #1",
      }),
      makeEvent({
        endDate: "2026-07-12",
        id: "evt-2",
        startDate: "2026-07-10",
        title: "Long Weekend",
      }),
      makeEvent({
        allDay: false,
        endDate: "2026-07-15",
        endTime: "10:30",
        exdates: ["2026-07-22", "2026-08-05"],
        id: "evt-3",
        location: "Conference Room A",
        notes: "Agenda",
        repeat: "weekdays",
        repeatUntil: "2026-09-01",
        startDate: "2026-07-15",
        startTime: "09:00",
        timeZone: "America/New_York",
        title: "Morning Standup",
      }),
      makeEvent({
        allDay: false,
        endDate: "2026-08-01",
        endTime: "16:00",
        id: "evt-4",
        repeat: "monthly",
        repeatInterval: 2,
        repeatUntil: "2027-02-01",
        startDate: "2026-08-01",
        startTime: "15:00",
        timeZone: "America/New_York",
        title: "Bi-Monthly Review",
      }),
    ];

    const ics = serializeCalendarToIcs({
      calendarName: "Work, Team; HQ",
      description: "Team schedule\nUpdated daily",
      dtStamp: FIXED_STAMP,
      events,
      timeZone: "America/New_York",
    });

    expect(ics).toContain("\r\n");
    expect(ics).toContain("DTSTART;VALUE=DATE:20260704\r\n");
    expect(ics).toContain("DTEND;VALUE=DATE:20260705\r\n");
    expect(ics).toContain("DTSTART;VALUE=DATE:20260710\r\n");
    expect(ics).toContain("DTEND;VALUE=DATE:20260713\r\n");
    expect(ics).toContain(
      "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;UNTIL=20260902T035959Z\r\n",
    );
    expect(ics).toContain(
      "EXDATE;TZID=America/New_York:20260722T090000,20260805T090000\r\n",
    );

    const parsed = parseIcsCalendar(ics);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.skippedCount).toBe(0);
    expect(parsed.calendarName).toBe("Work, Team; HQ");
    expect(parsed.description).toBe("Team schedule\nUpdated daily");
    expect(parsed.timeZone).toBe("America/New_York");
    expect(parsed.events).toHaveLength(4);

    expect(parsed.events[0]).toEqual({
      allDay: true,
      endDate: "2026-07-04",
      endTime: "",
      exdates: [],
      location: "Main St, Suite; 2\\B",
      notes: "Line 1\nLine 2, with; escapes\\",
      repeat: "",
      repeatInterval: 1,
      repeatUntil: "",
      startDate: "2026-07-04",
      startTime: "",
      timeZone: "",
      title: "Independence Day, Party; #1",
    });
    expect(parsed.events[1]?.endDate).toBe("2026-07-12");
    expect(parsed.events[2]).toMatchObject({
      allDay: false,
      endDate: "2026-07-15",
      endTime: "10:30",
      exdates: ["2026-07-22", "2026-08-05"],
      repeat: "weekdays",
      repeatInterval: 1,
      repeatUntil: "2026-09-01",
      startDate: "2026-07-15",
      startTime: "09:00",
      timeZone: "America/New_York",
    });
    expect(parsed.events[3]).toMatchObject({
      allDay: false,
      endDate: "2026-08-01",
      endTime: "16:00",
      repeat: "monthly",
      repeatInterval: 2,
      repeatUntil: "2027-02-01",
      startDate: "2026-08-01",
      startTime: "15:00",
      timeZone: "America/New_York",
    });
  });

  test("folds long UTF-8 lines to <= 75 octets without corrupting multi-byte characters", () => {
    const emojiTitle = `Launch ${"🚀".repeat(25)} celebration`;
    const ics = serializeCalendarToIcs({
      dtStamp: FIXED_STAMP,
      events: [
        makeEvent({
          id: "utf8-1",
          notes: "日本語テスト".repeat(20),
          startDate: "2026-09-01",
          title: emojiTitle,
        }),
      ],
    });
    const encoder = new TextEncoder();
    for (const line of ics.split("\r\n")) {
      expect(encoder.encode(line).length).toBeLessThanOrEqual(75);
    }
    const parsed = parseIcsCalendar(ics);
    expect(parsed.events[0]?.title).toBe(emojiTitle);
    expect(parsed.events[0]?.notes).toBe("日本語テスト".repeat(20));
  });

  test("ignores nested VALARM fields, handles BOM, folded tabs, quoted TZID, DURATION, COUNT, and RECURRENCE-ID", () => {
    const ics = [
      "\uFEFFBEGIN:VCALENDAR",
      "VERSION:2.0",
      "X-WR-CALNAME:Imported Feed",
      "X-WR-TIMEZONE:America/Los_Angeles",
      "BEGIN:VEVENT",
      "UID:series-1@example.com",
      'DTSTART;TZID="America/Los_Angeles":20260504T093000',
      "DURATION:PT1H30M",
      "SUMMARY:Weekly Sync",
      " folded title part",
      "DESCRIPTION:Keep this description",
      "\tcontinued on next line",
      "RRULE:FREQ=WEEKLY;COUNT=4",
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      "SUMMARY:ALARM SHOULD NOT OVERWRITE",
      "DESCRIPTION:ALARM DESC SHOULD NOT OVERWRITE",
      "TRIGGER:-PT15M",
      "END:VALARM",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:series-1@example.com",
      'RECURRENCE-ID;TZID="America/Los_Angeles":20260511T093000',
      'DTSTART;TZID="America/Los_Angeles":20260512T140000',
      'DTEND;TZID="America/Los_Angeles":20260512T150000',
      "SUMMARY:Weekly Sync (Moved to Tuesday)",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:cancelled-1@example.com",
      "STATUS:CANCELLED",
      "DTSTART;VALUE=DATE:20260520",
      "SUMMARY:Cancelled Event",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:all-day-dur@example.com",
      "DTSTART;VALUE=DATE:20260601",
      "DURATION:P3D",
      "SUMMARY:Three Day Offsite",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const parsed = parseIcsCalendar(ics);
    expect(parsed.calendarName).toBe("Imported Feed");
    expect(parsed.skippedCount).toBe(1);
    expect(parsed.events).toHaveLength(3);

    expect(parsed.events[0]).toMatchObject({
      allDay: false,
      endDate: "2026-05-04",
      endTime: "11:00",
      exdates: ["2026-05-11"],
      notes: "Keep this descriptioncontinued on next line",
      repeat: "weekly",
      repeatInterval: 1,
      repeatUntil: "2026-05-25",
      startDate: "2026-05-04",
      startTime: "09:30",
      timeZone: "America/Los_Angeles",
      title: "Weekly Syncfolded title part",
    });

    expect(parsed.events[1]).toMatchObject({
      endDate: "2026-05-12",
      endTime: "15:00",
      repeat: "",
      startDate: "2026-05-12",
      startTime: "14:00",
      title: "Weekly Sync (Moved to Tuesday)",
    });

    expect(parsed.events[2]).toMatchObject({
      allDay: true,
      endDate: "2026-06-03",
      startDate: "2026-06-01",
      title: "Three Day Offsite",
    });
  });

  test("records warnings for unsupported TZID, complex RRULE clauses, missing DTSTART, and missing VCALENDAR", () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:warn-1",
      "DTSTART;TZID=Eastern Standard Time:20260501T100000",
      "RRULE:FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1;COUNT=3",
      "SUMMARY:First Monday",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:broken-1",
      "SUMMARY:No Date",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\n");

    const parsed = parseIcsCalendar(ics);
    expect(parsed.skippedCount).toBe(1);
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0]).toMatchObject({
      repeat: "monthly",
      repeatUntil: "2026-07-01",
      timeZone: "",
      title: "First Monday",
    });
    expect(
      parsed.warnings.some((w) => w.includes("Eastern Standard Time")),
    ).toBe(true);
    expect(parsed.warnings.some((w) => w.includes("BYSETPOS"))).toBe(true);
    expect(parsed.warnings.some((w) => w.includes("missing DTSTART"))).toBe(
      true,
    );

    const invalid = parseIcsCalendar("not an ics file");
    expect(invalid.events).toHaveLength(0);
    expect(invalid.warnings).toContain(
      "File does not contain a VCALENDAR header.",
    );
  });

  test("computes weekday COUNT repeatUntil and sanitizes exported filenames", () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "DTSTART;VALUE=DATE:20260501", // Friday
      "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;COUNT=4", // Fri 1, Mon 4, Tue 5, Wed 6
      "SUMMARY:Sprint Days",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\n");
    const parsed = parseIcsCalendar(ics);
    expect(parsed.events[0]).toMatchObject({
      repeat: "weekdays",
      repeatUntil: "2026-05-06",
    });

    expect(buildCalendarIcsFilename("Family Calendar 2026!")).toBe(
      "family-calendar-2026.ics",
    );
    expect(buildCalendarIcsFilename("   ***   ")).toBe("calendar.ics");
  });

  test("preserves literal date for all-day EXDATE/RECURRENCE-ID with Z or TZID and warns on yearly Feb 29 and clamped COUNT/INTERVAL", () => {
    const ics = `BEGIN:VCALENDAR
VERSION:2.0
X-WR-TIMEZONE:America/New_York
BEGIN:VEVENT
UID:allday-z@example.com
DTSTART;VALUE=DATE:20260701
RRULE:FREQ=DAILY;COUNT=10
EXDATE:20260704T000000Z
EXDATE;TZID=Europe/Berlin:20260705T000000
SUMMARY:All Day Series
END:VEVENT
BEGIN:VEVENT
UID:allday-z@example.com
RECURRENCE-ID:20260706T000000Z
DTSTART;VALUE=DATE:20260707
SUMMARY:All Day Moved Z
END:VEVENT
BEGIN:VEVENT
UID:allday-z@example.com
RECURRENCE-ID;TZID=Europe/Berlin:20260708T000000
DTSTART;VALUE=DATE:20260709
SUMMARY:All Day Moved Berlin
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20240229
RRULE:FREQ=YEARLY;INTERVAL=1200;COUNT=9000
SUMMARY:Leap Day Series
END:VEVENT
END:VCALENDAR`.replace(/\n/gu, "\r\n");

    const parsed = parseIcsCalendar(ics);
    expect(parsed.events[0]).toMatchObject({
      exdates: ["2026-07-04", "2026-07-05", "2026-07-06", "2026-07-08"],
    });
    expect(parsed.warnings.some((w) => w.includes("Feb 29"))).toBe(true);
    expect(parsed.warnings.some((w) => w.includes("INTERVAL=1200"))).toBe(true);
    expect(parsed.warnings.some((w) => w.includes("COUNT=9000"))).toBe(true);

    const exported = serializeCalendarToIcsWithWarnings({
      dtStamp: FIXED_STAMP,
      events: [
        makeEvent({
          id: "leap-1",
          repeat: "yearly",
          startDate: "2024-02-29",
          title: "Leap Birthday",
        }),
      ],
    });
    expect(exported.warnings.some((w) => w.includes("Feb 29"))).toBe(true);
  });
});
