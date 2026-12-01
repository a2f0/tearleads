import { describe, expect, test } from "bun:test";
import {
  createInitialCalendarAgendaState,
  resolveAgendaJumpDayIso,
  stepCalendarAnchorDate,
  transitionCalendarAgendaState,
} from "./calendarAgendaMachine";
import { ALL_CALENDAR_DATES_RANGE, clampIsoDate } from "./calendarRange";

describe("calendarAgendaMachine", () => {
  test("initializes in jumping state, preserves targetDate in awaiting-data on query-failed, and settles on layout", () => {
    const initial = createInitialCalendarAgendaState("2026-12-01");
    expect(initial).toEqual({
      anchorDate: "2026-12-01",
      jumpId: 1,
      status: "jumping",
      targetDate: "2026-12-01",
      windowCenterDate: "2026-12-01",
    });
    expect(ALL_CALENDAR_DATES_RANGE).toEqual({
      rangeEnd: "9999-12-31",
      rangeStart: "0001-01-01",
    });
    expect(clampIsoDate("-0001-05-15")).toBe("0001-01-01");
    expect(clampIsoDate("0000-12-31")).toBe("0001-01-01");
    expect(clampIsoDate("10000-01-15")).toBe("9999-12-31");
    expect(stepCalendarAnchorDate("agenda", "9999-12-15", 1)).toBe(
      "9999-12-31",
    );

    // Scroll events, shift-window, and stale jumpIds are ignored while jumping.
    expect(
      transitionCalendarAgendaState(initial, {
        dateIso: "2026-12-10",
        type: "visible-day-changed",
      }),
    ).toBe(initial);
    expect(
      transitionCalendarAgendaState(initial, {
        nextCenterDate: "2026-10-01",
        type: "shift-window",
      }),
    ).toBe(initial);
    expect(
      transitionCalendarAgendaState(initial, {
        hasLayout: true,
        jumpId: 99,
        type: "jump-settled",
      }),
    ).toBe(initial);

    // Query failure enters awaiting-data (preserving targetDate so a subsequent
    // background/backfill success still pins Today, while unblocking manual user scroll).
    const awaitingData = transitionCalendarAgendaState(initial, {
      type: "query-failed",
    });
    expect(awaitingData).toEqual({
      anchorDate: "2026-12-01",
      jumpId: 1,
      status: "awaiting-data",
      targetDate: "2026-12-01",
      windowCenterDate: "2026-12-01",
    });
    expect(
      transitionCalendarAgendaState(awaitingData, {
        hasLayout: true,
        jumpId: 1,
        type: "jump-settled",
      }).status,
    ).toBe("browsing");
    expect(
      transitionCalendarAgendaState(awaitingData, { type: "user-scrolled" })
        .status,
    ).toBe("browsing");

    // Settling without measured layout enters awaiting-layout until layout-measured or user-scrolled.
    const awaiting = transitionCalendarAgendaState(initial, {
      hasLayout: false,
      jumpId: 1,
      type: "jump-settled",
    });
    expect(awaiting).toEqual({
      anchorDate: "2026-12-01",
      jumpId: 1,
      status: "awaiting-layout",
      targetDate: "2026-12-01",
      windowCenterDate: "2026-12-01",
    });
    expect(
      transitionCalendarAgendaState(awaiting, {
        nextCenterDate: "2026-10-01",
        type: "shift-window",
      }),
    ).toBe(awaiting);
    expect(
      transitionCalendarAgendaState(awaiting, {
        jumpId: 99,
        type: "layout-measured",
      }),
    ).toBe(awaiting);
    expect(
      transitionCalendarAgendaState(awaiting, {
        jumpId: 1,
        type: "layout-measured",
      }),
    ).toEqual({
      anchorDate: "2026-12-01",
      jumpId: 1,
      status: "browsing",
      windowCenterDate: "2026-12-01",
    });
    expect(
      transitionCalendarAgendaState(awaiting, { type: "user-scrolled" }).status,
    ).toBe("browsing");
  });

  test("tracks visible day, shifts windowCenterDate in browsing, and resets windowCenterDate on explicit jumps", () => {
    let state = transitionCalendarAgendaState(
      createInitialCalendarAgendaState("2026-12-01"),
      { hasLayout: true, jumpId: 1, type: "jump-settled" },
    );

    expect(
      transitionCalendarAgendaState(state, {
        dateIso: "2026-12-01",
        type: "visible-day-changed",
      }),
    ).toBe(state);

    state = transitionCalendarAgendaState(state, {
      dateIso: "2032-04-10",
      type: "visible-day-changed",
    });
    expect(state.anchorDate).toBe("2032-04-10");
    expect(state.windowCenterDate).toBe("2026-12-01");

    state = transitionCalendarAgendaState(state, {
      nextCenterDate: "2032-04-10",
      type: "shift-window",
    });
    expect(state.windowCenterDate).toBe("2032-04-10");
    expect(state.anchorDate).toBe("2032-04-10");
    expect(
      transitionCalendarAgendaState(state, {
        nextCenterDate: "2032-04-10",
        type: "shift-window",
      }),
    ).toBe(state);

    const stepped = transitionCalendarAgendaState(state, {
      delta: 1,
      type: "step",
      view: "agenda",
    });
    expect(stepped.anchorDate).toBe("2032-05-10");
    expect(stepped.windowCenterDate).toBe("2032-05-10");
    expect(stepped.status).toBe("jumping");

    const reentered = transitionCalendarAgendaState(state, {
      type: "enter-agenda",
    });
    expect(reentered.status).toBe("jumping");
    if (reentered.status === "jumping") {
      expect(reentered.targetDate).toBe("2032-04-10");
      expect(reentered.windowCenterDate).toBe("2032-04-10");
    }

    const distant = transitionCalendarAgendaState(state, {
      targetDate: "2045-01-15",
      type: "navigate",
    });
    expect(distant.anchorDate).toBe("2045-01-15");
    expect(distant.windowCenterDate).toBe("2045-01-15");

    expect(
      resolveAgendaJumpDayIso(
        [
          { dateIso: "2020-05-10" },
          { dateIso: "2026-12-05" },
          { dateIso: "2035-10-20" },
        ],
        "2026-12-01",
      ),
    ).toBe("2026-12-05");
    expect(
      resolveAgendaJumpDayIso([{ dateIso: "2020-05-10" }], "2026-12-01"),
    ).toBe("2020-05-10");
    expect(resolveAgendaJumpDayIso([], "2026-12-01")).toBeNull();
  });
});
