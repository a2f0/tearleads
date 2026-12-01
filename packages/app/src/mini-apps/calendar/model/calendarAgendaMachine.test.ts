import { describe, expect, test } from "bun:test";
import { diffDaysIso } from "../../../document-types/calendar/calendarRecurrence";
import {
  AGENDA_MAX_EMPTY_AUTO_STEPS,
  AGENDA_MAX_WINDOW_DAYS,
  createInitialCalendarAgendaState,
  extendAgendaRange,
  resolveAgendaJumpDayIso,
  resolveEffectiveRenderRange,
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
      jumpId: 1,
      rangeEnd: "2027-03-31",
      rangeStart: "2026-09-02",
      status: "browsing",
    });
  });

  test("tracks visible day, steps, enters agenda from current anchor, and reuses comfort window", () => {
    let state = transitionCalendarAgendaState(
      createInitialCalendarAgendaState("2026-12-01"),
      { jumpId: 1, type: "jump-settled" },
    );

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

    const reentered = transitionCalendarAgendaState(state, {
      type: "enter-agenda",
    });
    expect(reentered).toEqual({
      anchorDate: "2027-01-05",
      jumpId: 2,
      rangeEnd: "2027-03-31",
      rangeStart: "2026-09-02",
      status: "jumping",
      targetDate: "2027-01-05",
    });

    const stepped = transitionCalendarAgendaState(state, {
      delta: 1,
      type: "step",
      view: "agenda",
    });
    expect(stepped.anchorDate).toBe("2027-02-05");
    expect(stepped.status).toBe("jumping");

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

  test("extends backward and forward and enforces AGENDA_MAX_WINDOW_DAYS strictly even across sparse years", () => {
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

    expect(
      transitionCalendarAgendaState(state, {
        direction: "forward",
        firstRenderedDay: "2026-12-01",
        lastRenderedDay: "2026-12-10",
        type: "reach-edge",
      }),
    ).toBe(state);

    state = transitionCalendarAgendaState(state, {
      firstRenderedDay: "2026-08-10",
      lastRenderedDay: "2026-12-10",
      rangeEnd: state.rangeEnd,
      rangeStart: state.rangeStart,
      stillAtEdge: true,
      type: "extension-settled",
    });
    expect(state.status).toBe("browsing");

    // Repeated forward extensions across sparse years never exceed 366 days,
    // clamping anchorDate inside the active window when old months slide off.
    for (let gesture = 0; gesture < 4; gesture += 1) {
      state = transitionCalendarAgendaState(state, {
        direction: "forward",
        firstRenderedDay: "2026-08-10",
        lastRenderedDay: "2026-12-10",
        type: "reach-edge",
      });
      expect(diffDaysIso(state.rangeStart, state.rangeEnd)).toBeLessThanOrEqual(
        AGENDA_MAX_WINDOW_DAYS,
      );
      expect(state.anchorDate >= state.rangeStart).toBe(true);
      expect(state.anchorDate <= state.rangeEnd).toBe(true);
      state = transitionCalendarAgendaState(state, {
        firstRenderedDay: "2026-08-10",
        lastRenderedDay: "2026-12-10",
        rangeEnd: state.rangeEnd,
        rangeStart: state.rangeStart,
        stillAtEdge: false,
        type: "extension-settled",
      });
    }
  });

  test("auto-steps across empty chunks up to AGENDA_MAX_EMPTY_AUTO_STEPS per gesture", () => {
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
      expect(diffDaysIso(state.rangeStart, state.rangeEnd)).toBeLessThanOrEqual(
        AGENDA_MAX_WINDOW_DAYS,
      );
    }

    state = transitionCalendarAgendaState(state, {
      firstRenderedDay: "2026-12-01",
      lastRenderedDay: "2026-12-01",
      rangeEnd: state.rangeEnd,
      rangeStart: state.rangeStart,
      stillAtEdge: true,
      type: "extension-settled",
    });
    expect(state.status).toBe("browsing");
  });

  test("rolls range back to fallbackRange on query-failed and resolves effective render ranges", () => {
    const initial = createInitialCalendarAgendaState("2026-12-01");
    const browsing = transitionCalendarAgendaState(initial, {
      jumpId: 1,
      type: "jump-settled",
    });
    const loaded = {
      rangeEnd: browsing.rangeEnd,
      rangeStart: browsing.rangeStart,
    };
    const extending = transitionCalendarAgendaState(browsing, {
      direction: "forward",
      firstRenderedDay: "2026-12-01",
      lastRenderedDay: "2026-12-01",
      type: "reach-edge",
    });

    // Stale query-failed for another range is ignored.
    expect(
      transitionCalendarAgendaState(extending, {
        fallbackRange: loaded,
        rangeEnd: "2026-12-31",
        rangeStart: "2026-12-01",
        type: "query-failed",
      }),
    ).toBe(extending);

    // Failed extension rolls rangeStart/rangeEnd back to loaded fallbackRange.
    const rolledBack = transitionCalendarAgendaState(extending, {
      fallbackRange: loaded,
      rangeEnd: extending.rangeEnd,
      rangeStart: extending.rangeStart,
      type: "query-failed",
    });
    expect(rolledBack).toEqual({
      anchorDate: "2026-12-01",
      jumpId: 1,
      rangeEnd: loaded.rangeEnd,
      rangeStart: loaded.rangeStart,
      status: "browsing",
    });

    const slid = extendAgendaRange({
      direction: "forward",
      rangeEnd: "2027-01-01",
      rangeStart: "2026-01-01",
    });
    expect(diffDaysIso(slid.rangeStart, slid.rangeEnd)).toBe(
      AGENDA_MAX_WINDOW_DAYS,
    );

    const requested = { rangeEnd: "2027-03-31", rangeStart: "2026-09-02" };
    const prevLoaded = { rangeEnd: "2026-12-31", rangeStart: "2026-12-01" };
    const disjointLoaded = { rangeEnd: "2025-02-01", rangeStart: "2025-01-01" };

    expect(
      resolveEffectiveRenderRange({
        agendaState: initial,
        loadedRange: prevLoaded,
        requestedRange: requested,
        view: "month",
      }),
    ).toBe(requested);
    expect(
      resolveEffectiveRenderRange({
        agendaState: initial,
        loadedRange: prevLoaded,
        requestedRange: requested,
        view: "agenda",
      }),
    ).toBe(prevLoaded);
    expect(
      resolveEffectiveRenderRange({
        agendaState: initial,
        loadedRange: disjointLoaded,
        requestedRange: requested,
        view: "agenda",
      }),
    ).toBe(requested);
    expect(
      resolveEffectiveRenderRange({
        agendaState: extending,
        loadedRange: prevLoaded,
        requestedRange: requested,
        view: "agenda",
      }),
    ).toBe(prevLoaded);
    expect(
      resolveEffectiveRenderRange({
        agendaState: rolledBack,
        loadedRange: requested,
        requestedRange: requested,
        view: "agenda",
      }),
    ).toBe(requested);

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
