import { describe, expect, test } from "bun:test";
import { parseIcsCalendar, serializeCalendarToIcs } from "./calendarIcs";
import {
  expectWarnings,
  exportEvents,
  FIXED_STAMP,
  makeEvent,
  parseIcsEvents,
} from "./calendarIcs.testUtils";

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
    const parsed = parseIcsEvents(
      [
        [
          "DTSTART;VALUE=DATE:20260504",
          "RRULE:FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR",
          "SUMMARY:Daily Weekdays",
        ],
        [
          "DTSTART;VALUE=DATE:20260512",
          "RRULE:FREQ=MONTHLY;BYDAY=2TU",
          "SUMMARY:Second Tuesday",
        ],
        [
          "DTSTART;VALUE=DATE:20260504",
          "RRULE:FREQ=WEEKLY;BYDAY=WE",
          "SUMMARY:Wrong Weekday",
        ],
        [
          "DTSTART;VALUE=DATE:20260504",
          "RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TU,WE,TH,FR",
          "SUMMARY:Biweekly Weekdays",
        ],
        [
          "DTSTART;VALUE=DATE:20260901",
          "RRULE:FREQ=DAILY;UNTIL=20260901T000000Z",
          "SUMMARY:All Day Utc Until",
        ],
        [
          "DTSTART;VALUE=DATE:20260910",
          "RRULE:FREQ=DAILY;UNTIL=20260901",
          "SUMMARY:Early Until",
        ],
        [
          "DTSTART;VALUE=DATE:20260910",
          "RRULE:FREQ=DAILY;UNTIL=NOTADATE",
          "SUMMARY:Broken Until",
        ],
        [
          "DTSTART;VALUE=DATE:20260504",
          "RRULE:FREQ=WEEKLY;INTERVAL=999;BYDAY=MO,TU,WE,TH,FR;COUNT=5000",
          "SUMMARY:Huge Count",
        ],
        [
          "DTSTART;TZID=America/New_York:20260701T090000",
          "DTEND;TZID=America/Los_Angeles:20260701T120000",
          "SUMMARY:JFK to LAX",
        ],
      ],
      "America/New_York",
    );
    expect(parsed.events).toMatchObject([
      {
        repeat: "weekdays",
        repeatInterval: 1,
      },
      { repeat: "monthly" },
      { repeat: "weekly" },
      {
        repeat: "weekly",
        repeatInterval: 2,
      },
      { repeatUntil: "2026-09-01" },
      { repeatUntil: "2026-09-10" },
      { repeatUntil: "2026-09-10" },
      { repeatUntil: "9999-12-31" },
      {
        endDate: "2026-07-01",
        endTime: "15:00",
        startTime: "09:00",
        timeZone: "America/New_York",
      },
    ]);
    expectWarnings(
      parsed,
      "BYDAY=2TU",
      "BYDAY=WE",
      "INTERVAL=2",
      "Clamped RRULE UNTIL",
      "NOTADATE",
    );

    const serialized = exportEvents([
      {
        id: "wd-2",
        repeat: "weekdays",
        repeatInterval: 2,
        startDate: "2026-05-04",
        title: "Every Other Weekday",
      },
    ]);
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

    const parsedEdge = parseIcsEvents([
      [
        "UID:ny-series@example.com",
        "DTSTART;TZID=America/New_York:20260701T090000",
        "DTEND;TZID=America/New_York:20260701T100000",
        "RRULE:FREQ=DAILY;UNTIL=20260710T125959Z",
        "EXDATE;TZID=Asia/Tokyo:20260704T010000",
        "RDATE;VALUE=DATE:20260715",
        "SUMMARY:NY Daily",
      ],
      [
        "UID:ny-series@example.com",
        "RECURRENCE-ID;TZID=Asia/Tokyo:20260706T010000",
        "DTSTART;TZID=America/New_York:20260705T140000",
        "DTEND;TZID=America/New_York:20260705T150000",
        "SUMMARY:NY Daily Moved",
      ],
    ]);
    expect(parsedEdge.events[0]).toMatchObject({
      exdates: ["2026-07-03", "2026-07-05"],
      repeatUntil: "2026-07-09",
    });
    expectWarnings(parsedEdge, "RDATE");
  });

  test("preserves UTC on recurring events, exports multi-day timed events without endTime, scales multi-day BYDAY COUNT, and warns on monthly day 29-31", () => {
    // 1) Recurring UTC event in America/New_York calendar keeps UTC (no Sunday weekday shift),
    //    while a one-off UTC event still converts to calendar timezone.
    const parsed = parseIcsEvents(
      [
        [
          "UID:utc-weekdays@example.com",
          "DTSTART:20260706T020000Z",
          "DTEND:20260706T030000Z",
          "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
          "SUMMARY:UTC Weekday Series",
        ],
        [
          "UID:utc-oneoff@example.com",
          "DTSTART:20260706T150000Z",
          "DTEND:20260706T160000Z",
          "SUMMARY:UTC One-Off",
        ],
        [
          "DTSTART;VALUE=DATE:20260504",
          "RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=12",
          "SUMMARY:MWF 12 Sessions",
        ],
        [
          "DTSTART;VALUE=DATE:20260131",
          "RRULE:FREQ=MONTHLY;COUNT=3",
          "SUMMARY:Month End Billing",
        ],
      ],
      "America/New_York",
    );
    expect(parsed.events).toMatchObject([
      {
        endDate: "2026-07-06",
        endTime: "03:00",
        repeat: "weekdays",
        startDate: "2026-07-06",
        startTime: "02:00",
        timeZone: "UTC",
      },
      {
        endTime: "12:00",
        startTime: "11:00",
        timeZone: "America/New_York",
      },
      {
        repeat: "weekly",
        repeatUntil: "2026-05-25",
      },
      { repeat: "monthly", repeatUntil: "2026-03-31" },
    ]);
    expectWarnings(parsed, "day 31");

    // 4) Exporting timed multi-day event without endTime emits DTEND 23:59 + warning and preserves span on round-trip;
    //    exporting monthly day-31 recurrence also warns.
    const serialized = exportEvents(
      [
        {
          allDay: false,
          endDate: "2026-08-05",
          endTime: "",
          id: "multi-no-end",
          startDate: "2026-08-02",
          startTime: "09:00",
          timeZone: "America/New_York",
          title: "Conference Trip",
        },
        {
          id: "month-31",
          repeat: "monthly",
          startDate: "2026-01-31",
          title: "Monthly Rent",
        },
      ],
      "America/New_York",
    );
    expectWarnings(serialized, "without an end time", "day 31");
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
    const parsedNy = parseIcsEvents(
      [
        [
          "UID:non-shift@example.com",
          "DTSTART:20260706T150000Z",
          "DTEND:20260706T160000Z",
          "RRULE:FREQ=WEEKLY",
          "SUMMARY:Noonish UTC Weekly",
        ],
        [
          "UID:non-shift@example.com",
          "RECURRENCE-ID:20260713T150000Z",
          "DTSTART:20260713T170000Z",
          "DTEND:20260713T180000Z",
          "SUMMARY:Noonish UTC Moved",
        ],
        [
          "UID:shift@example.com",
          "DTSTART:20260706T020000Z",
          "DTEND:20260706T030000Z",
          "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
          "SUMMARY:Late Night UTC Weekdays",
        ],
        [
          "UID:shift@example.com",
          "RECURRENCE-ID:20260713T020000Z",
          "DTSTART:20260713T040000Z",
          "DTEND:20260713T050000Z",
          "SUMMARY:Late Night UTC Moved",
        ],
      ],
      "America/New_York",
    );
    expect(parsedNy.events).toMatchObject([
      {
        exdates: ["2026-07-13"],
        startDate: "2026-07-06",
        startTime: "11:00",
        timeZone: "America/New_York",
      },
      {
        startDate: "2026-07-13",
        startTime: "13:00",
        timeZone: "America/New_York",
      },
      {
        exdates: ["2026-07-13"],
        startDate: "2026-07-06",
        startTime: "02:00",
        timeZone: "UTC",
      },
      {
        startDate: "2026-07-13",
        startTime: "04:00",
        timeZone: "UTC",
      },
    ]);
    expectWarnings(parsedNy, "daylight saving", "shifts its date");

    // 2) Non-DST zone (Asia/Tokyo) converts non-shifting recurring UTC cleanly with ZERO warnings.
    const parsedTokyo = parseIcsEvents(
      [
        [
          "DTSTART:20260706T020000Z",
          "DTEND:20260706T030000Z",
          "RRULE:FREQ=WEEKLY",
          "SUMMARY:Tokyo Weekly",
        ],
      ],
      "Asia/Tokyo",
    );
    expect(parsedTokyo.warnings).toEqual([]);
    expect(parsedTokyo.events[0]).toMatchObject({
      startDate: "2026-07-06",
      startTime: "11:00",
      timeZone: "Asia/Tokyo",
    });

    // 3) One-off UTC without any calendar zone warns.
    const parsedNoZone = parseIcsEvents([
      ["DTSTART:20260706T150000Z", "SUMMARY:No Zone UTC"],
    ]);
    expectWarnings(parsedNoZone, "without a calendar time");

    // 4) Lossless BYMONTHDAY / BYMONTH matching DTSTART produce ZERO warnings,
    //    while multi-value BYMONTHDAY still warns.
    const parsedLossless = parseIcsEvents([
      [
        "DTSTART;VALUE=DATE:20260515",
        "RRULE:FREQ=MONTHLY;BYMONTHDAY=15",
        "SUMMARY:Mid Month",
      ],
      [
        "DTSTART;VALUE=DATE:20260704",
        "RRULE:FREQ=YEARLY;BYMONTH=7;BYMONTHDAY=4",
        "SUMMARY:July Fourth",
      ],
    ]);
    expect(parsedLossless.warnings).toEqual([]);

    const parsedMulti = parseIcsEvents([
      [
        "DTSTART;VALUE=DATE:20260501",
        "RRULE:FREQ=MONTHLY;BYMONTHDAY=1,15",
        "SUMMARY:Payday",
      ],
      [
        "DTSTART;VALUE=DATE:20260704",
        "RRULE:FREQ=YEARLY;BYMONTHDAY=4",
        "SUMMARY:Fourth Of Every Month",
      ],
    ]);
    expectWarnings(parsedMulti, "BYMONTHDAY");
    expect(
      parseIcsEvents([
        [
          "DTSTART;VALUE=DATE:20260704",
          "RRULE:FREQ=YEARLY;BYMONTHDAY=4",
          "SUMMARY:Yearly Without ByMonth",
        ],
      ]).warnings,
    ).toContainEqual(expect.stringContaining("BYMONTHDAY"));

    // 5) Converted recurring UTC series crossing DST keeps inclusive UNTIL and
    //    matches EXDATE/RECURRENCE-ID across midnight offset shifts.
    const parsedDstCross = parseIcsEvents(
      [
        [
          "UID:dst-until@example.com",
          "DTSTART:20260706T150000Z",
          "DTEND:20260706T160000Z",
          "RRULE:FREQ=WEEKLY;UNTIL=20261207T150000Z",
          "SUMMARY:Summer To Winter Weekly",
        ],
        [
          "UID:midnight-cross@example.com",
          "DTSTART:20260706T043000Z",
          "DTEND:20260706T053000Z",
          "RRULE:FREQ=WEEKLY",
          "EXDATE:20261207T043000Z",
          "SUMMARY:Early Morning NY Weekly",
        ],
        [
          "UID:midnight-cross@example.com",
          "RECURRENCE-ID:20261214T043000Z",
          "DTSTART:20261214T150000Z",
          "DTEND:20261214T160000Z",
          "SUMMARY:Early Morning NY Moved",
        ],
      ],
      "America/New_York",
    );
    expect(parsedDstCross.events).toMatchObject([
      {
        repeatUntil: "2026-12-07",
        startTime: "11:00",
        timeZone: "America/New_York",
      },
      {
        exdates: ["2026-12-07", "2026-12-14"],
        startDate: "2026-07-06",
        startTime: "00:30",
        timeZone: "America/New_York",
      },
      { repeat: "", startDate: "2026-12-14", startTime: "10:00" },
    ]);
  });
});
