import { describe, expect, test } from "bun:test";
import { diffDaysIso } from "../../../document-types/calendar/calendarRecurrence";
import {
  AGENDA_MAX_EMPTY_AUTO_STEPS,
  AGENDA_MAX_WINDOW_DAYS,
  createInitialCalendarAgendaState,
  extendAgendaRange,
  resolveAgendaJumpDayIso,
  transitionCalendarAgendaState,
} from "./calendarAgendaMachine";

describe("calendarAgendaMachine", () => {
  test("initializes in jumping state around target date and settles into browsing", () => {
    const initial = createInitialCalendarAgendaState("2026-12-01");
    expect(initial).toEqual({
      anchorDate: "2026-12-01",
      jumpId: 1,
      rangeEnd: "2027-03-31",
      rangeStart: "2026-09-02",
      status: "jumping",
      targetDate: "2026-12-01",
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
        direction: "backward",
        firstRenderedDay: "2026-12-01",
        lastRenderedDay: "2026-12-01",
        type: "reach-edge",
      }),
    ).toBe(initial);
    expect(
      transitionCalendarAgendaState(initial, {
        jumpId: 99,
        type: "jump-settled",
      }),
    ).toBe(initial);

    const browsing = transitionCalendarAgendaState(initial, {
      jumpId: 1,
      type: "jump-settled",
    });
    expect(browsing).toEqual({
      anchorDate: "2026-12-01",
      emptyBackwardSteps: 0,
      emptyForwardSteps: 0,
      jumpId: 1,
      rangeEnd: "2027-03-31",
      rangeStart: "2026-09-02",
      status: "browsing",
    });
  });

  test("tracks visible day while browsing and reuses loaded range on nearby navigate", () => {
    let state = transitionCalendarAgendaState(
      createInitialCalendarAgendaState("2026-12-01"),
      { jumpId: 1, type: "jump-settled" },
    );

    // Same date returns identical state reference.
    expect(
      transitionCalendarAgendaState(state, {
        dateIso: "2026-12-01",
        type: "visible-day-changed",
      }),
    ).toBe(state);

    state = transitionCalendarAgendaState(state, {
      dateIso: "2027-01-05",
      type: "visible-day-changed",
    });
    expect(state.anchorDate).toBe("2027-01-05");

    // Navigating back to Today within the comfort window preserves [rangeStart, rangeEnd].
    const nearbyJump = transitionCalendarAgendaState(state, {
      targetDate: "2026-12-01",
      type: "navigate",
    });
    expect(nearbyJump).toEqual({
      anchorDate: "2026-12-01",
      jumpId: 2,
      rangeEnd: "2027-03-31",
      rangeStart: "2026-09-02",
      status: "jumping",
      targetDate: "2026-12-01",
    });

    // Navigating outside the loaded window re-centers [rangeStart, rangeEnd].
    const distantJump = transitionCalendarAgendaState(state, {
      targetDate: "2028-06-15",
      type: "navigate",
    });
    expect(distantJump).toEqual({
      anchorDate: "2028-06-15",
      jumpId: 2,
      rangeEnd: "2028-10-13",
      rangeStart: "2028-03-17",
      status: "jumping",
      targetDate: "2028-06-15",
    });
  });

  test("extends backward and forward, ignores duplicate reach-edge while extending, and slides window past max span", () => {
    let state = transitionCalendarAgendaState(
      createInitialCalendarAgendaState("2026-12-01"),
      { jumpId: 1, type: "jump-settled" },
    );

    state = transitionCalendarAgendaState(state, {
      direction: "backward",
      firstRenderedDay: "2026-12-01",
      lastRenderedDay: "2026-12-10",
      type: "reach-edge",
    });
    expect(state.status).toBe("extending");
    expect(state.rangeStart).toBe("2026-06-04");
    expect(state.rangeEnd).toBe("2027-03-31");

    // Concurrent reach-edge or stale extension-settled is ignored while extending.
    expect(
      transitionCalendarAgendaState(state, {
        direction: "forward",
        firstRenderedDay: "2026-12-01",
        lastRenderedDay: "2026-12-10",
        type: "reach-edge",
      }),
    ).toBe(state);
    expect(
      transitionCalendarAgendaState(state, {
        firstRenderedDay: "2026-08-01",
        lastRenderedDay: "2026-12-10",
        rangeEnd: "2027-01-01",
        rangeStart: "2026-01-01",
        stillAtEdge: false,
        type: "extension-settled",
      }),
    ).toBe(state);

    // Discovering an earlier event resets emptyBackwardSteps and returns to browsing.
    state = transitionCalendarAgendaState(state, {
      firstRenderedDay: "2026-08-10",
      lastRenderedDay: "2026-12-10",
      rangeEnd: state.rangeEnd,
      rangeStart: state.rangeStart,
      stillAtEdge: true,
      type: "extension-settled",
    });
    expect(state.status).toBe("browsing");
    if (state.status === "browsing") {
      expect(state.emptyBackwardSteps).toBe(0);
    }

    // Extending backward again exceeds AGENDA_MAX_WINDOW_DAYS, sliding rangeEnd
    // while never trimming past anchorDate.
    state = transitionCalendarAgendaState(state, {
      direction: "backward",
      firstRenderedDay: "2026-08-10",
      lastRenderedDay: "2026-12-10",
      type: "reach-edge",
    });
    expect(state.status).toBe("extending");
    expect(diffDaysIso(state.rangeStart, state.rangeEnd)).toBeLessThanOrEqual(
      AGENDA_MAX_WINDOW_DAYS,
    );
    expect(state.rangeEnd >= state.anchorDate).toBe(true);
  });

  test("auto-steps across empty chunks up to AGENDA_MAX_EMPTY_AUTO_STEPS, then stops until re-armed", () => {
    let state = transitionCalendarAgendaState(
      createInitialCalendarAgendaState("2026-12-01"),
      { jumpId: 1, type: "jump-settled" },
    );

    state = transitionCalendarAgendaState(state, {
      direction: "forward",
      firstRenderedDay: "2026-12-01",
      lastRenderedDay: "2026-12-01",
      type: "reach-edge",
    });
    expect(state.status).toBe("extending");

    for (let step = 1; step < AGENDA_MAX_EMPTY_AUTO_STEPS; step += 1) {
      state = transitionCalendarAgendaState(state, {
        firstRenderedDay: "2026-12-01",
        lastRenderedDay: "2026-12-01",
        rangeEnd: state.rangeEnd,
        rangeStart: state.rangeStart,
        stillAtEdge: true,
        type: "extension-settled",
      });
      expect(state.status).toBe("extending");
    }

    // Final empty step settles into browsing instead of looping forever.
    state = transitionCalendarAgendaState(state, {
      firstRenderedDay: "2026-12-01",
      lastRenderedDay: "2026-12-01",
      rangeEnd: state.rangeEnd,
      rangeStart: state.rangeStart,
      stillAtEdge: true,
      type: "extension-settled",
    });
    expect(state.status).toBe("browsing");
    if (state.status === "browsing") {
      expect(state.emptyForwardSteps).toBe(AGENDA_MAX_EMPTY_AUTO_STEPS);
    }

    // Further forward reach-edge is suppressed until user scrolls back to clear.
    expect(
      transitionCalendarAgendaState(state, {
        direction: "forward",
        firstRenderedDay: "2026-12-01",
        lastRenderedDay: "2026-12-01",
        type: "reach-edge",
      }),
    ).toBe(state);

    state = transitionCalendarAgendaState(state, {
      direction: "forward",
      type: "clear-empty-steps",
    });
    if (state.status === "browsing") {
      expect(state.emptyForwardSteps).toBe(0);
    }
  });

  test("recovers to browsing on matching query-failed and preserves anchorDate when sliding", () => {
    const jumping = createInitialCalendarAgendaState("2026-12-01");
    expect(
      transitionCalendarAgendaState(jumping, {
        rangeEnd: "2026-12-31",
        rangeStart: "2026-12-01",
        type: "query-failed",
      }),
    ).toBe(jumping);

    const recovered = transitionCalendarAgendaState(jumping, {
      rangeEnd: jumping.rangeEnd,
      rangeStart: jumping.rangeStart,
      type: "query-failed",
    });
    expect(recovered.status).toBe("browsing");

    // Preserve anchorDate even if sliding window trim would otherwise pass it.
    const slid = extendAgendaRange({
      direction: "forward",
      preserveDate: "2026-01-05",
      rangeEnd: "2027-01-01",
      rangeStart: "2026-01-01",
    });
    expect(slid.rangeStart).toBe("2026-01-05");

    expect(
      resolveAgendaJumpDayIso(
        [
          { dateIso: "2026-11-10" },
          { dateIso: "2026-12-05" },
          { dateIso: "2026-12-20" },
        ],
        "2026-12-01",
      ),
    ).toBe("2026-12-05");
    expect(
      resolveAgendaJumpDayIso([{ dateIso: "2026-11-10" }], "2026-12-01"),
    ).toBe("2026-11-10");
    expect(resolveAgendaJumpDayIso([], "2026-12-01")).toBeNull();
  });
});
