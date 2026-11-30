import { afterEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_CALENDAR_PREFERENCES,
  ensureCalendarVisible,
  loadCalendarPreferences,
  parseCalendarPreferences,
  saveCalendarPreferences,
  toggleHiddenCalendarId,
  toggleOverlayPreference,
} from "./calendarPreferences";

afterEach(() => {
  globalThis.localStorage.clear();
});

describe("calendarPreferences", () => {
  test("parses defaults safely on missing or malformed payloads", () => {
    expect(parseCalendarPreferences(null)).toEqual(
      DEFAULT_CALENDAR_PREFERENCES,
    );
    expect(parseCalendarPreferences("not-json")).toEqual(
      DEFAULT_CALENDAR_PREFERENCES,
    );
    expect(parseCalendarPreferences("[]")).toEqual(
      DEFAULT_CALENDAR_PREFERENCES,
    );
    expect(
      parseCalendarPreferences(
        JSON.stringify({
          hiddenCalendarIds: ["cal-b", "", 42, "cal-a", "cal-b"],
          overlays: { birthday: false, expiration: "bad" },
          view: "unknown",
          weekStartsOn: 3,
        }),
      ),
    ).toEqual({
      hiddenCalendarIds: ["cal-a", "cal-b"],
      overlays: { birthday: false, expiration: true, todo_due: true },
      view: "month",
      weekStartsOn: 0,
    });
  });

  test("persists per-identity preferences independently and toggles sources and overlays", () => {
    let prefs = DEFAULT_CALENDAR_PREFERENCES;
    prefs = toggleHiddenCalendarId(prefs, "cal-1");
    prefs = toggleOverlayPreference(prefs, "expiration");
    prefs = { ...prefs, view: "week", weekStartsOn: 1 };

    saveCalendarPreferences("alice-fp", prefs);
    expect(loadCalendarPreferences("alice-fp")).toEqual(prefs);
    expect(loadCalendarPreferences("bob-fp")).toEqual(
      DEFAULT_CALENDAR_PREFERENCES,
    );

    const visibleAgain = ensureCalendarVisible(prefs, "cal-1");
    expect(visibleAgain.hiddenCalendarIds).toEqual([]);
    expect(ensureCalendarVisible(visibleAgain, "cal-1")).toBe(visibleAgain);
  });
});
