import { describe, expect, test } from "bun:test";
import type { CalendarEventRecord } from "./calendarEventFields";
import {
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

describe("calendarIcs RRULE, DST, and timezone edge cases", () => {
  test("preserves exact repeatUntil date across positive and negative UTC offset time zones", () => {
    for (const tz of ["Asia/Tokyo", "Pacific/Honolulu", "America/New_York"]) {
      const ics = serializeCalendarToIcs({
        dtStamp: FIXED_STAMP,
        events: [
          makeEvent({
            allDay: false,
            endTime: "10:00",
            id: `tz-${tz}`,
            repeat: "daily",
            repeatUntil: "2026-07-10",
            startDate: "2026-07-01",
            startTime: "09:00",
            timeZone: tz,
            title: `Daily in ${tz}`,
          }),
        ],
        timeZone: tz,
      });
      const parsed = parseIcsCalendar(ics);
      expect(parsed.events[0]?.repeatUntil).toBe("2026-07-10");
      expect(parsed.events[0]?.timeZone).toBe(tz);
    }
  });

  test("handles BYDAY outside WEEKLY, mismatched weekly BYDAY, all-day/early/invalid UNTIL, cross-TZ DTEND, and adversarial COUNT without stalling", () => {
    const ics = `BEGIN:VCALENDAR
VERSION:2.0
X-WR-TIMEZONE:America/New_York
BEGIN:VEVENT
DTSTART;VALUE=DATE:20260504
RRULE:FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR
SUMMARY:Daily Weekdays
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20260512
RRULE:FREQ=MONTHLY;BYDAY=2TU
SUMMARY:Second Tuesday
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20260504
RRULE:FREQ=WEEKLY;BYDAY=WE
SUMMARY:Wrong Weekday
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20260504
RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TU,WE,TH,FR
SUMMARY:Biweekly Weekdays
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20260901
RRULE:FREQ=DAILY;UNTIL=20260901T000000Z
SUMMARY:All Day Utc Until
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20260910
RRULE:FREQ=DAILY;UNTIL=20260901
SUMMARY:Early Until
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20260910
RRULE:FREQ=DAILY;UNTIL=NOTADATE
SUMMARY:Broken Until
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20260504
RRULE:FREQ=WEEKLY;INTERVAL=999;BYDAY=MO,TU,WE,TH,FR;COUNT=5000
SUMMARY:Huge Count
END:VEVENT
BEGIN:VEVENT
DTSTART;TZID=America/New_York:20260701T090000
DTEND;TZID=America/Los_Angeles:20260701T120000
SUMMARY:JFK to LAX
END:VEVENT
END:VCALENDAR`.replace(/\n/gu, "\r\n");

    const parsed = parseIcsCalendar(ics);
    expect(parsed.events).toHaveLength(9);
    expect(parsed.events[0]).toMatchObject({
      repeat: "weekdays",
      repeatInterval: 1,
    });
    expect(parsed.events[1]).toMatchObject({ repeat: "monthly" });
    expect(parsed.events[2]).toMatchObject({ repeat: "weekly" });
    expect(parsed.events[3]).toMatchObject({
      repeat: "weekly",
      repeatInterval: 2,
    });
    expect(parsed.events[4]).toMatchObject({ repeatUntil: "2026-09-01" });
    expect(parsed.events[5]).toMatchObject({ repeatUntil: "2026-09-10" });
    expect(parsed.events[6]).toMatchObject({ repeatUntil: "2026-09-10" });
    expect(parsed.events[7]).toMatchObject({ repeatUntil: "9999-12-31" });
    expect(parsed.events[8]).toMatchObject({
      endDate: "2026-07-01",
      endTime: "15:00",
      startTime: "09:00",
      timeZone: "America/New_York",
    });
    expect(parsed.warnings.some((w) => w.includes("BYDAY=2TU"))).toBe(true);
    expect(parsed.warnings.some((w) => w.includes("BYDAY=WE"))).toBe(true);
    expect(parsed.warnings.some((w) => w.includes("INTERVAL=2"))).toBe(true);
    expect(parsed.warnings.some((w) => w.includes("Clamped RRULE UNTIL"))).toBe(
      true,
    );
    expect(parsed.warnings.some((w) => w.includes("NOTADATE"))).toBe(true);

    const serialized = serializeCalendarToIcsWithWarnings({
      dtStamp: FIXED_STAMP,
      events: [
        makeEvent({
          id: "wd-2",
          repeat: "weekdays",
          repeatInterval: 2,
          startDate: "2026-05-04",
          title: "Every Other Weekday",
        }),
      ],
    });
    expect(serialized.warnings).toHaveLength(1);
    const roundTripped = parseIcsCalendar(serialized.icsText);
    expect(roundTripped.events[0]).toMatchObject({
      repeat: "weekdays",
      repeatInterval: 2,
    });
  });

  test("handles DST boundaries accurately, respects timed UNTIL time-of-day, converts cross-TZ EXDATE/RECURRENCE-ID, and warns on RDATE", () => {
    const sydneyIcs = serializeCalendarToIcs({
      dtStamp: FIXED_STAMP,
      events: [
        makeEvent({
          allDay: false,
          endTime: "10:00",
          id: "syd-dst",
          repeat: "daily",
          repeatUntil: "2026-04-04",
          startDate: "2026-04-01",
          startTime: "09:00",
          timeZone: "Australia/Sydney",
          title: "Sydney DST Series",
        }),
      ],
      timeZone: "Australia/Sydney",
    });
    expect(sydneyIcs).toContain("UNTIL=20260404T125959Z\r\n");
    const parsedSydney = parseIcsCalendar(sydneyIcs);
    expect(parsedSydney.events[0]?.repeatUntil).toBe("2026-04-04");

    const edgeIcs = `BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:ny-series@example.com
DTSTART;TZID=America/New_York:20260701T090000
DTEND;TZID=America/New_York:20260701T100000
RRULE:FREQ=DAILY;UNTIL=20260710T125959Z
EXDATE;TZID=Asia/Tokyo:20260704T010000
RDATE;VALUE=DATE:20260715
SUMMARY:NY Daily
END:VEVENT
BEGIN:VEVENT
UID:ny-series@example.com
RECURRENCE-ID;TZID=Asia/Tokyo:20260706T010000
DTSTART;TZID=America/New_York:20260705T140000
DTEND;TZID=America/New_York:20260705T150000
SUMMARY:NY Daily Moved
END:VEVENT
END:VCALENDAR`.replace(/\n/gu, "\r\n");
    const parsedEdge = parseIcsCalendar(edgeIcs);
    expect(parsedEdge.events[0]).toMatchObject({
      exdates: ["2026-07-03", "2026-07-05"],
      repeatUntil: "2026-07-09",
    });
    expect(parsedEdge.warnings.some((w) => w.includes("RDATE"))).toBe(true);
  });

  test("preserves UTC on recurring events, exports multi-day timed events without endTime, scales multi-day BYDAY COUNT, and warns on monthly day 29-31", () => {
    // 1) Recurring UTC event in America/New_York calendar keeps UTC (no Sunday weekday shift),
    //    while a one-off UTC event still converts to calendar timezone.
    const utcIcs = `BEGIN:VCALENDAR
VERSION:2.0
X-WR-TIMEZONE:America/New_York
BEGIN:VEVENT
UID:utc-weekdays@example.com
DTSTART:20260706T020000Z
DTEND:20260706T030000Z
RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR
SUMMARY:UTC Weekday Series
END:VEVENT
BEGIN:VEVENT
UID:utc-oneoff@example.com
DTSTART:20260706T150000Z
DTEND:20260706T160000Z
SUMMARY:UTC One-Off
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20260504
RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=12
SUMMARY:MWF 12 Sessions
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20260131
RRULE:FREQ=MONTHLY;COUNT=3
SUMMARY:Month End Billing
END:VEVENT
END:VCALENDAR`.replace(/\n/gu, "\r\n");
    const parsed = parseIcsCalendar(utcIcs);
    expect(parsed.events[0]).toMatchObject({
      endDate: "2026-07-06",
      endTime: "03:00",
      repeat: "weekdays",
      startDate: "2026-07-06",
      startTime: "02:00",
      timeZone: "UTC",
    });
    expect(parsed.events[1]).toMatchObject({
      endTime: "12:00",
      startTime: "11:00",
      timeZone: "America/New_York",
    });
    expect(parsed.events[2]).toMatchObject({
      repeat: "weekly",
      repeatUntil: "2026-05-25",
    });
    expect(parsed.warnings.some((w) => w.includes("day 31"))).toBe(true);

    // 4) Exporting timed multi-day event without endTime emits DTEND 23:59 + warning and preserves span on round-trip;
    //    exporting monthly day-31 recurrence also warns.
    const serialized = serializeCalendarToIcsWithWarnings({
      dtStamp: FIXED_STAMP,
      events: [
        makeEvent({
          allDay: false,
          endDate: "2026-08-05",
          endTime: "",
          id: "multi-no-end",
          startDate: "2026-08-02",
          startTime: "09:00",
          timeZone: "America/New_York",
          title: "Conference Trip",
        }),
        makeEvent({
          id: "month-31",
          repeat: "monthly",
          startDate: "2026-01-31",
          title: "Monthly Rent",
        }),
      ],
      timeZone: "America/New_York",
    });
    expect(
      serialized.warnings.some((w) => w.includes("without an end time")),
    ).toBe(true);
    expect(serialized.warnings.some((w) => w.includes("day 31"))).toBe(true);
    const roundTripped = parseIcsCalendar(serialized.icsText);
    const trip = roundTripped.events.find((e) => e.title === "Conference Trip");
    expect(trip).toMatchObject({
      endDate: "2026-08-05",
      endTime: "23:59",
      startDate: "2026-08-02",
      startTime: "09:00",
    });
  });

  test("converts non-shifting recurring UTC events with DST warnings, warns on missing calendar zone, and avoids false BYMONTH/BYMONTHDAY warnings", () => {
    // 1) Non-shifting recurring UTC event in DST zone converts to local time + emits DST warning;
    //    date-shifting recurring UTC event stays UTC + warns; overrides match their master.
    const nyRecurringUtc = `BEGIN:VCALENDAR
VERSION:2.0
X-WR-TIMEZONE:America/New_York
BEGIN:VEVENT
UID:non-shift@example.com
DTSTART:20260706T150000Z
DTEND:20260706T160000Z
RRULE:FREQ=WEEKLY
SUMMARY:Noonish UTC Weekly
END:VEVENT
BEGIN:VEVENT
UID:non-shift@example.com
RECURRENCE-ID:20260713T150000Z
DTSTART:20260713T170000Z
DTEND:20260713T180000Z
SUMMARY:Noonish UTC Moved
END:VEVENT
BEGIN:VEVENT
UID:shift@example.com
DTSTART:20260706T020000Z
DTEND:20260706T030000Z
RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR
SUMMARY:Late Night UTC Weekdays
END:VEVENT
BEGIN:VEVENT
UID:shift@example.com
RECURRENCE-ID:20260713T020000Z
DTSTART:20260713T040000Z
DTEND:20260713T050000Z
SUMMARY:Late Night UTC Moved
END:VEVENT
END:VCALENDAR`.replace(/\n/gu, "\r\n");

    const parsedNy = parseIcsCalendar(nyRecurringUtc);
    expect(parsedNy.events[0]).toMatchObject({
      exdates: ["2026-07-13"],
      startDate: "2026-07-06",
      startTime: "11:00",
      timeZone: "America/New_York",
    });
    expect(parsedNy.events[1]).toMatchObject({
      startDate: "2026-07-13",
      startTime: "13:00",
      timeZone: "America/New_York",
    });
    expect(parsedNy.events[2]).toMatchObject({
      exdates: ["2026-07-13"],
      startDate: "2026-07-06",
      startTime: "02:00",
      timeZone: "UTC",
    });
    expect(parsedNy.events[3]).toMatchObject({
      startDate: "2026-07-13",
      startTime: "04:00",
      timeZone: "UTC",
    });
    expect(parsedNy.warnings.some((w) => w.includes("daylight saving"))).toBe(
      true,
    );
    expect(parsedNy.warnings.some((w) => w.includes("shifts its date"))).toBe(
      true,
    );

    // 2) Non-DST zone (Asia/Tokyo) converts non-shifting recurring UTC cleanly with ZERO warnings.
    const tokyoIcs = `BEGIN:VCALENDAR
VERSION:2.0
X-WR-TIMEZONE:Asia/Tokyo
BEGIN:VEVENT
DTSTART:20260706T020000Z
DTEND:20260706T030000Z
RRULE:FREQ=WEEKLY
SUMMARY:Tokyo Weekly
END:VEVENT
END:VCALENDAR`.replace(/\n/gu, "\r\n");
    const parsedTokyo = parseIcsCalendar(tokyoIcs);
    expect(parsedTokyo.warnings).toEqual([]);
    expect(parsedTokyo.events[0]).toMatchObject({
      startDate: "2026-07-06",
      startTime: "11:00",
      timeZone: "Asia/Tokyo",
    });

    // 3) One-off UTC without any calendar zone warns.
    const noZoneIcs = `BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
DTSTART:20260706T150000Z
SUMMARY:No Zone UTC
END:VEVENT
END:VCALENDAR`.replace(/\n/gu, "\r\n");
    const parsedNoZone = parseIcsCalendar(noZoneIcs);
    expect(
      parsedNoZone.warnings.some((w) => w.includes("without a calendar time")),
    ).toBe(true);

    // 4) Lossless BYMONTHDAY / BYMONTH matching DTSTART produce ZERO warnings,
    //    while multi-value BYMONTHDAY still warns.
    const rruleNoiseIcs = `BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
DTSTART;VALUE=DATE:20260515
RRULE:FREQ=MONTHLY;BYMONTHDAY=15
SUMMARY:Mid Month
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20260704
RRULE:FREQ=YEARLY;BYMONTH=7;BYMONTHDAY=4
SUMMARY:July Fourth
END:VEVENT
END:VCALENDAR`.replace(/\n/gu, "\r\n");
    const parsedLossless = parseIcsCalendar(rruleNoiseIcs);
    expect(parsedLossless.warnings).toEqual([]);

    const multiMonthDay = `BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
DTSTART;VALUE=DATE:20260501
RRULE:FREQ=MONTHLY;BYMONTHDAY=1,15
SUMMARY:Payday
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20260704
RRULE:FREQ=YEARLY;BYMONTHDAY=4
SUMMARY:Fourth Of Every Month
END:VEVENT
END:VCALENDAR`.replace(/\n/gu, "\r\n");
    const parsedMulti = parseIcsCalendar(multiMonthDay);
    expect(parsedMulti.warnings.some((w) => w.includes("BYMONTHDAY"))).toBe(
      true,
    );
    expect(
      parseIcsCalendar(
        "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART;VALUE=DATE:20260704\r\nRRULE:FREQ=YEARLY;BYMONTHDAY=4\r\nSUMMARY:Yearly Without ByMonth\r\nEND:VEVENT\r\nEND:VCALENDAR",
      ).warnings.some((w) => w.includes("BYMONTHDAY")),
    ).toBe(true);

    // 5) Converted recurring UTC series crossing DST keeps inclusive UNTIL and
    //    matches EXDATE/RECURRENCE-ID across midnight offset shifts.
    const dstCrossUtc = `BEGIN:VCALENDAR
VERSION:2.0
X-WR-TIMEZONE:America/New_York
BEGIN:VEVENT
UID:dst-until@example.com
DTSTART:20260706T150000Z
DTEND:20260706T160000Z
RRULE:FREQ=WEEKLY;UNTIL=20261207T150000Z
SUMMARY:Summer To Winter Weekly
END:VEVENT
BEGIN:VEVENT
UID:midnight-cross@example.com
DTSTART:20260706T043000Z
DTEND:20260706T053000Z
RRULE:FREQ=WEEKLY
EXDATE:20261207T043000Z
SUMMARY:Early Morning NY Weekly
END:VEVENT
BEGIN:VEVENT
UID:midnight-cross@example.com
RECURRENCE-ID:20261214T043000Z
DTSTART:20261214T150000Z
DTEND:20261214T160000Z
SUMMARY:Early Morning NY Moved
END:VEVENT
END:VCALENDAR`.replace(/\n/gu, "\r\n");
    const parsedDstCross = parseIcsCalendar(dstCrossUtc);
    expect(parsedDstCross.events[0]).toMatchObject({
      repeatUntil: "2026-12-07",
      startTime: "11:00",
      timeZone: "America/New_York",
    });
    expect(parsedDstCross.events[1]).toMatchObject({
      exdates: ["2026-12-07", "2026-12-14"],
      startDate: "2026-07-06",
      startTime: "00:30",
      timeZone: "America/New_York",
    });
  });
});
