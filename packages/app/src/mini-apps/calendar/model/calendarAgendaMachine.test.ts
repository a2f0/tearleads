import { describe, expect, test } from "bun:test";
import { diffDaysIso } from "../../../document-types/calendar/calendarRecurrence";
import { resolveEffectiveRenderRange } from "../hooks/useCalendarController";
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
      jumpId: 1,
      rangeEnd: "2027-03-31",
      rangeStart: "2026-09-02",
      status: "browsing",
    });
  });

  test("tracks visible day, steps from live state.anchorDate, and reuses loaded range on nearby navigate", () => {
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

    const stepped = transitionCalendarAgendaState(state, {
      delta: 1,
      type: "step",
      view: "agenda",
    });
    expect(stepped.anchorDate).toBe("2027-02-05");
    expect(stepped.status).toBe("jumping");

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

    state = transitionCalendarAgendaState(state, {
      firstRenderedDay: "2026-08-10",
      lastRenderedDay: "2026-12-10",
      rangeEnd: state.rangeEnd,
      rangeStart: state.rangeStart,
      stillAtEdge: true,
      type: "extension-settled",
    });
    expect(state.status).toBe("browsing");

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

  test("auto-steps across empty chunks up to AGENDA_MAX_EMPTY_AUTO_STEPS per gesture, then allows another user scroll", () => {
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

    // Final empty auto-step settles cleanly into browsing without infinite looping.
    state = transitionCalendarAgendaState(state, {
      firstRenderedDay: "2026-12-01",
      lastRenderedDay: "2026-12-01",
      rangeEnd: state.rangeEnd,
      rangeStart: state.rangeStart,
      stillAtEdge: true,
      type: "extension-settled",
    });
    expect(state.status).toBe("browsing");

    // Subsequent user scroll toward the same edge can still extend further.
    const nextGesture = transitionCalendarAgendaState(state, {
      direction: "forward",
      firstRenderedDay: "2026-12-01",
      lastRenderedDay: "2026-12-01",
      type: "reach-edge",
    });
    expect(nextGesture.status).toBe("extending");
    expect(nextGesture.rangeEnd > state.rangeEnd).toBe(true);
  });

  test("recovers on query-failed, preserves anchorDate when sliding, and resolves effective render ranges", () => {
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

    const slid = extendAgendaRange({
      direction: "forward",
      preserveDate: "2026-01-05",
      rangeEnd: "2027-01-01",
      rangeStart: "2026-01-01",
    });
    expect(slid.rangeStart).toBe("2026-01-05");

    // resolveEffectiveRenderRange covers non-agenda, extending, jumping, and browsing.
    const requested = { rangeEnd: "2027-03-31", rangeStart: "2026-09-02" };
    const prevLoaded = { rangeEnd: "2026-12-31", rangeStart: "2026-12-01" };
    const disjointLoaded = { rangeEnd: "2025-02-01", rangeStart: "2025-01-01" };

    expect(
      resolveEffectiveRenderRange({
        agendaState: jumping,
        loadedRange: prevLoaded,
        requestedRange: requested,
        view: "month",
      }),
    ).toBe(requested);
    expect(
      resolveEffectiveRenderRange({
        agendaState: jumping,
        loadedRange: prevLoaded,
        requestedRange: requested,
        view: "agenda",
      }),
    ).toBe(prevLoaded);
    expect(
      resolveEffectiveRenderRange({
        agendaState: jumping,
        loadedRange: disjointLoaded,
        requestedRange: requested,
        view: "agenda",
      }),
    ).toBe(requested);

    const extending = transitionCalendarAgendaState(recovered, {
      direction: "backward",
      firstRenderedDay: "2026-12-01",
      lastRenderedDay: "2026-12-01",
      type: "reach-edge",
    });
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
        agendaState: recovered,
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
