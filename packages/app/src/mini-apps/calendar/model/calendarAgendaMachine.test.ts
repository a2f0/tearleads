import { describe, expect, test } from "bun:test";
import {
  ALL_CALENDAR_DATES_RANGE,
  createInitialCalendarAgendaState,
  resolveAgendaJumpDayIso,
  transitionCalendarAgendaState,
} from "./calendarAgendaMachine";

describe("calendarAgendaMachine", () => {
  test("initializes in jumping state and settles to browsing with layout or awaiting-layout without layout", () => {
    const initial = createInitialCalendarAgendaState("2026-12-01");
    expect(initial).toEqual({
      anchorDate: "2026-12-01",
      horizonEnd: "2027-12-01",
      horizonStart: "2025-12-01",
      jumpId: 1,
      status: "jumping",
      targetDate: "2026-12-01",
    });
    expect(ALL_CALENDAR_DATES_RANGE).toEqual({
      rangeEnd: "9999-12-31",
      rangeStart: "0001-01-01",
    });

    // Scroll events and stale jumpIds are ignored while jumping.
    expect(
      transitionCalendarAgendaState(initial, {
        dateIso: "2026-12-10",
        type: "visible-day-changed",
      }),
    ).toBe(initial);
    expect(
      transitionCalendarAgendaState(initial, {
        currentHorizon: "2025-12-01",
        direction: "backward",
        type: "extend-horizon",
      }),
    ).toBe(initial);
    expect(
      transitionCalendarAgendaState(initial, {
        hasLayout: true,
        jumpId: 99,
        type: "jump-settled",
      }),
    ).toBe(initial);

    // Settling without measured layout enters awaiting-layout until layout-measured or user-scrolled.
    const awaiting = transitionCalendarAgendaState(initial, {
      hasLayout: false,
      jumpId: 1,
      type: "jump-settled",
    });
    expect(awaiting).toEqual({
      anchorDate: "2026-12-01",
      horizonEnd: "2027-12-01",
      horizonStart: "2025-12-01",
      jumpId: 1,
      status: "awaiting-layout",
      targetDate: "2026-12-01",
    });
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
      horizonEnd: "2027-12-01",
      horizonStart: "2025-12-01",
      jumpId: 1,
      status: "browsing",
    });
    expect(
      transitionCalendarAgendaState(awaiting, { type: "user-scrolled" }).status,
    ).toBe("browsing");

    // Settling with measured layout goes directly to browsing.
    expect(
      transitionCalendarAgendaState(initial, {
        hasLayout: true,
        jumpId: 1,
        type: "jump-settled",
      }).status,
    ).toBe("browsing");
  });

  test("tracks visible day, steps, enters agenda, and grows recurrence horizon monotonically without trimming", () => {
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

    // Extending forward from an effective horizon of 2035-06-14 advances straight to 2036-06-13
    // while keeping horizonStart intact (never trimming past events).
    state = transitionCalendarAgendaState(state, {
      currentHorizon: "2035-06-14",
      direction: "forward",
      type: "extend-horizon",
    });
    expect(state.horizonStart).toBe("2025-12-01");
    expect(state.horizonEnd).toBe("2036-06-13");

    // Extending backward from an effective horizon of 2019-03-15 steps back to 2018-03-15
    // while keeping horizonEnd at 2036-06-13.
    state = transitionCalendarAgendaState(state, {
      currentHorizon: "2019-03-15",
      direction: "backward",
      type: "extend-horizon",
    });
    expect(state.horizonStart).toBe("2018-03-15");
    expect(state.horizonEnd).toBe("2036-06-13");

    const stepped = transitionCalendarAgendaState(state, {
      delta: 1,
      type: "step",
      view: "agenda",
    });
    expect(stepped.anchorDate).toBe("2032-05-10");
    expect(stepped.status).toBe("jumping");

    const reentered = transitionCalendarAgendaState(state, {
      type: "enter-agenda",
    });
    expect(reentered.status).toBe("jumping");
    if (reentered.status === "jumping") {
      expect(reentered.targetDate).toBe("2032-04-10");
    }

    // Navigating to 2045 expands horizonEnd to cover 2046 while preserving 2018 horizonStart.
    const distant = transitionCalendarAgendaState(state, {
      targetDate: "2045-01-15",
      type: "navigate",
    });
    expect(distant.horizonStart).toBe("2018-03-15");
    expect(distant.horizonEnd).toBe("2046-01-15");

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
