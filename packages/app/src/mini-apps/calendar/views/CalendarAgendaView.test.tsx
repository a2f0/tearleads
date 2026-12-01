import { afterEach, expect, test } from "bun:test";
import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { CALENDAR_LABELS } from "../labels";
import {
  type CalendarAgendaEvent,
  createInitialCalendarAgendaState,
  transitionCalendarAgendaState,
} from "../model/calendarAgendaMachine";
import type { CalendarQueryState } from "../model/calendarQueryMachine";
import {
  buildCalendarDayEntries,
  type CalendarVisibleRange,
  formatCalendarHeading,
} from "../model/calendarViewModel";
import { CalendarAgendaView } from "./CalendarAgendaView";

afterEach(() => {
  cleanup();
});

const SAMPLE_SOURCE: CalendarSourceRow = {
  canWrite: true,
  color: "blue",
  containerId: "root-1",
  containerName: "/",
  description: null,
  documentId: null,
  linkedContainerCount: 1,
  localId: "cal-1",
  organizationId: "org-1",
  timeZone: null,
  title: "Personal",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

function makeCalendarItem(
  id: string,
  title: string,
  dateIso: string,
): CalendarItemRow {
  return {
    allDay: true,
    calendarColor: "blue",
    canWrite: true,
    category: "event",
    containerId: "root-1",
    documentId: null,
    documentKind: "calendar",
    documentTitle: "Personal",
    endDate: dateIso,
    endTime: null,
    exdates: [],
    itemKey: `event:${id}`,
    localId: "cal-1",
    location: "",
    notes: "",
    repeat: "",
    repeatInterval: 1,
    repeatUntil: null,
    rowId: id,
    startDate: dateIso,
    startTime: null,
    timeZone: null,
    title,
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

/**
 * Stand in for browser layout in happy-dom:
 * - `.calendar-agenda` viewport is 300px tall.
 * - `.calendar-agenda-runway` uses its inline `style.height`.
 * - Each `[data-agenda-day]` section is 80px tall, stacked with 16px gap inside
 *   `.calendar-agenda-days` after the top runway.
 */
const MOCK_DAY_HEIGHT = 80;
const MOCK_DAY_GAP = 16;
const MOCK_VIEWPORT_HEIGHT = 300;
const LAYOUT_PROPS = [
  "clientHeight",
  "offsetHeight",
  "offsetTop",
  "scrollHeight",
] as const;

function readRunwayHeight(el: Element | null, checkNotFirst = false): number {
  if (
    !(el instanceof HTMLElement) ||
    !el.classList.contains("calendar-agenda-runway") ||
    (checkNotFirst && el === el.parentElement?.firstElementChild)
  ) {
    return 0;
  }
  return Number.parseFloat(el.style.height) || 0;
}

function computeMockDaysHeight(daysEl: Element | null): number {
  if (!daysEl) return 0;
  const count = daysEl.querySelectorAll("[data-agenda-day]").length;
  return count === 0
    ? 48
    : count * MOCK_DAY_HEIGHT + Math.max(0, count - 1) * MOCK_DAY_GAP;
}

function installAgendaLayoutMock() {
  const saved = LAYOUT_PROPS.map(
    (prop) =>
      [
        prop,
        Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop),
      ] as const,
  );

  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains("calendar-agenda")
        ? MOCK_VIEWPORT_HEIGHT
        : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      if (this.hasAttribute("data-agenda-day")) return MOCK_DAY_HEIGHT;
      if (this.classList.contains("calendar-agenda-days")) {
        return computeMockDaysHeight(this);
      }
      return readRunwayHeight(this);
    },
  });
  Object.defineProperty(HTMLElement.prototype, "offsetTop", {
    configurable: true,
    get(this: HTMLElement) {
      if (this.classList.contains("calendar-agenda-days")) {
        return readRunwayHeight(this.parentElement?.firstElementChild ?? null);
      }
      if (!this.hasAttribute("data-agenda-day")) return 0;
      const daysEl = this.parentElement;
      const base = readRunwayHeight(
        daysEl?.parentElement?.firstElementChild ?? null,
      );
      const siblings = daysEl
        ? Array.from(daysEl.querySelectorAll("[data-agenda-day]"))
        : [];
      return (
        base +
        Math.max(0, siblings.indexOf(this)) * (MOCK_DAY_HEIGHT + MOCK_DAY_GAP)
      );
    },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLElement) {
      if (!this.classList.contains("calendar-agenda")) return 0;
      return (
        readRunwayHeight(this.firstElementChild) +
        computeMockDaysHeight(this.querySelector(".calendar-agenda-days")) +
        readRunwayHeight(this.lastElementChild, true)
      );
    },
  });

  return () => {
    for (const [prop, descriptor] of saved) {
      if (descriptor) {
        Object.defineProperty(HTMLElement.prototype, prop, descriptor);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, prop);
      }
    }
  };
}

function InfiniteAgendaHarness(params: {
  readonly allItems: ReadonlyArray<CalendarItemRow>;
  readonly deferred?: boolean;
  readonly flushQueryRef?: { current: (() => void) | null };
  readonly onDispatchRef?: {
    current: ((event: CalendarAgendaEvent) => void) | null;
  };
  readonly todayIso: string;
}) {
  const {
    allItems,
    deferred = false,
    flushQueryRef,
    onDispatchRef,
    todayIso,
  } = params;
  const [state, dispatchAgenda] = useReducer(
    transitionCalendarAgendaState,
    todayIso,
    createInitialCalendarAgendaState,
  );
  if (onDispatchRef) {
    onDispatchRef.current = dispatchAgenda;
  }

  const [settledRange, setSettledRange] = useState<CalendarVisibleRange>(
    () => ({
      rangeEnd: state.rangeEnd,
      rangeStart: state.rangeStart,
    }),
  );
  const [deferredStatus, setDeferredStatus] =
    useState<CalendarQueryState["status"]>("ready");
  const pendingRangeRef = useRef<CalendarVisibleRange | null>(null);

  useEffect(() => {
    if (
      !deferred ||
      (settledRange.rangeStart === state.rangeStart &&
        settledRange.rangeEnd === state.rangeEnd)
    ) {
      return;
    }
    pendingRangeRef.current = {
      rangeEnd: state.rangeEnd,
      rangeStart: state.rangeStart,
    };
    setDeferredStatus("loading");
  }, [
    deferred,
    settledRange.rangeEnd,
    settledRange.rangeStart,
    state.rangeEnd,
    state.rangeStart,
  ]);

  if (flushQueryRef) {
    flushQueryRef.current = () => {
      const next = pendingRangeRef.current;
      if (!next) return;
      pendingRangeRef.current = null;
      setSettledRange(next);
      setDeferredStatus("ready");
    };
  }

  const loadedRange = useMemo(
    () =>
      deferred
        ? settledRange
        : { rangeEnd: state.rangeEnd, rangeStart: state.rangeStart },
    [deferred, settledRange, state.rangeEnd, state.rangeStart],
  );
  const queryStatus: CalendarQueryState["status"] = deferred
    ? deferredStatus
    : "ready";
  const visibleItems = useMemo(
    () =>
      allItems.filter(
        (item) =>
          item.startDate <= loadedRange.rangeEnd &&
          item.endDate >= loadedRange.rangeStart,
      ),
    [allItems, loadedRange.rangeEnd, loadedRange.rangeStart],
  );
  const entriesByDay = useMemo(
    () =>
      buildCalendarDayEntries({
        calendarColorByLocalId: new Map([[SAMPLE_SOURCE.localId, "blue"]]),
        items: visibleItems,
        rangeEnd: loadedRange.rangeEnd,
        rangeStart: loadedRange.rangeStart,
      }),
    [loadedRange.rangeEnd, loadedRange.rangeStart, visibleItems],
  );
  const sourcesByLocalId = useMemo(
    () => new Map([[SAMPLE_SOURCE.localId, SAMPLE_SOURCE]]),
    [],
  );
  const infinite = useMemo(
    () => ({
      dispatchAgenda,
      loadedRange,
      queryFailedRange: null,
      queryStatus,
      state,
    }),
    [loadedRange, queryStatus, state],
  );
  const heading = formatCalendarHeading("agenda", state.anchorDate, 0);

  return (
    <div>
      <h2 data-testid="toolbar-heading">{heading}</h2>
      <CalendarAgendaView
        entriesByDay={entriesByDay}
        infinite={infinite}
        onDateContextMenu={() => undefined}
        onOpenEntry={() => undefined}
        rangeEnd={loadedRange.rangeEnd}
        rangeStart={loadedRange.rangeStart}
        sourcesByLocalId={sourcesByLocalId}
        todayIso={todayIso}
      />
    </div>
  );
}

test("Agenda pins empty Today at the top, preserves scroll anchor when prepending past events, and tracks heading when scrolling forward", async () => {
  const restoreLayout = installAgendaLayoutMock();
  const dispatchRef: {
    current: ((event: CalendarAgendaEvent) => void) | null;
  } = { current: null };

  try {
    const items: CalendarItemRow[] = [
      // Outside initial [2026-09-02, 2027-03-31] window (loaded on backward scroll):
      makeCalendarItem("summer", "Summer Kickoff", "2026-07-15"),
      // Inside initial past buffer (rendered above Today):
      makeCalendarItem("oct", "October Review", "2026-10-10"),
      makeCalendarItem("nov", "November Retro", "2026-11-20"),
      // Today (2026-12-01) intentionally has NO events.
      // Inside initial future buffer (rendered below Today):
      makeCalendarItem("jan", "January Planning", "2027-01-12"),
      makeCalendarItem("mar", "March Demo", "2027-03-18"),
      // Outside initial window (loaded on forward scroll):
      makeCalendarItem("may", "May Summit", "2027-05-22"),
    ];

    const view = render(
      <InfiniteAgendaHarness
        allItems={items}
        onDispatchRef={dispatchRef}
        todayIso="2026-12-01"
      />,
    );

    const frame = view.getByRole("region", { name: "Agenda" });

    // Today renders its day heading and muted empty label even with 0 events,
    // and scrollTop is positioned directly onto Today's section (index 2:
    // 72px top runway + 2 * 96px = 264px), keeping Oct & Nov hidden above.
    const todaySection = frame.querySelector<HTMLElement>(
      '[data-agenda-day="2026-12-01"]',
    );
    expect(todaySection).toBeTruthy();
    expect(todaySection?.textContent).toContain("Today");
    expect(todaySection?.textContent).toContain(
      CALENDAR_LABELS.agendaTodayEmpty,
    );
    await waitFor(() => {
      expect(frame.scrollTop).toBe(todaySection?.offsetTop ?? -1);
    });
    expect(frame.scrollTop).toBe(264);
    expect(view.getByTestId("toolbar-heading").textContent).toBe(
      "December 2026",
    );
    expect(view.queryByText("Summer Kickoff")).toBeNull();
    expect(view.queryByText("May Summit")).toBeNull();

    // Scroll backward near the top (scrollTop = 100):
    // October Review is at offsetTop 72, so its viewportOffset is 72 - 100 = -28px.
    frame.scrollTop = 100;
    fireEvent.scroll(frame);

    // Summer Kickoff (2026-07-15) prepends above October Review (+96px), and
    // scroll anchoring shifts scrollTop from 100 -> 196 so October Review stays
    // at exact viewportOffset -28px without jumping!
    await waitFor(() => {
      expect(view.getByText("Summer Kickoff")).toBeTruthy();
    });
    const octSection = frame.querySelector<HTMLElement>(
      '[data-agenda-day="2026-10-10"]',
    );
    expect((octSection?.offsetTop ?? 0) - frame.scrollTop).toBe(-28);
    expect(frame.scrollTop).toBe(196);
    expect(view.getByTestId("toolbar-heading").textContent).toBe(
      "October 2026",
    );

    // Scroll forward into March 2027 near the bottom of rendered days:
    // Days are now [Jul, Oct, Nov, Today, Jan, Mar] (6 days -> daysHeight = 560,
    // daysBottom = 72 + 560 = 632). Scrolling to 460 puts Mar at top (offsetTop 552
    // -> Jan at 456..536, at 460 Jan's bottom is 536 > 464, at 540 Mar is top!).
    frame.scrollTop = 540;
    fireEvent.scroll(frame);

    await waitFor(() => {
      expect(view.getByText("May Summit")).toBeTruthy();
    });
    expect(view.getByTestId("toolbar-heading").textContent).toBe("March 2027");

    // Navigating back to Today snaps scrollTop straight onto Today's section
    // and restores the toolbar heading to December 2026.
    dispatchRef.current?.({ targetDate: "2026-12-01", type: "navigate" });
    await waitFor(() => {
      const updatedToday = frame.querySelector<HTMLElement>(
        '[data-agenda-day="2026-12-01"]',
      );
      expect(frame.scrollTop).toBe(updatedToday?.offsetTop ?? -1);
    });
    expect(view.getByTestId("toolbar-heading").textContent).toBe(
      "December 2026",
    );
  } finally {
    restoreLayout();
  }
});

test("Agenda holds existing DOM steady while async extension loads and anchors scrollTop when sliding trims old top days", async () => {
  const restoreLayout = installAgendaLayoutMock();
  const flushQueryRef: { current: (() => void) | null } = { current: null };

  try {
    const items: CalendarItemRow[] = [
      makeCalendarItem("sep", "September Kickoff", "2026-09-10"),
      makeCalendarItem("mar", "March Review", "2027-03-15"),
      makeCalendarItem("jun", "June Milestone", "2027-06-10"),
      makeCalendarItem("sep-next", "Next September", "2027-09-10"),
    ];
    const view = render(
      <InfiniteAgendaHarness
        allItems={items}
        deferred
        flushQueryRef={flushQueryRef}
        todayIso="2026-12-01"
      />,
    );
    const frame = view.getByRole("region", { name: "Agenda" });

    // Initial days: [2026-09-10 (72), 2026-12-01 (168), 2027-03-15 (264)].
    await waitFor(() => {
      expect(frame.scrollTop).toBe(168);
    });

    // Scroll down near March Review (scrollTop = 250 -> March is at 264, +14px).
    frame.scrollTop = 250;
    fireEvent.scroll(frame);

    // While the forward query is still "loading", June Milestone is not yet mounted.
    expect(view.queryByText("June Milestone")).toBeNull();
    act(() => flushQueryRef.current?.());
    await waitFor(() => {
      expect(view.getByText("June Milestone")).toBeTruthy();
    });

    // Scroll down again to trigger a second forward chunk (+180d total > 366d),
    // which trims 2026-09-10 (-96px) from the top while appending 2027-09-10!
    // June Milestone is currently at index 3 (72 + 3 * 96 = 360). At scrollTop 350,
    // June Milestone is at viewportOffset 360 - 350 = +10px.
    frame.scrollTop = 350;
    fireEvent.scroll(frame);
    act(() => flushQueryRef.current?.());

    await waitFor(() => {
      expect(view.getByText("Next September")).toBeTruthy();
    });
    expect(view.queryByText("September Kickoff")).toBeNull();
    const juneSection = frame.querySelector<HTMLElement>(
      '[data-agenda-day="2027-06-10"]',
    );
    // Even though 2026-09-10 was trimmed off the top (-96px), scrollTop adjusted
    // from 350 -> 254 so June Milestone stayed at exact +10px viewportOffset!
    expect((juneSection?.offsetTop ?? 0) - frame.scrollTop).toBe(10);
    expect(frame.scrollTop).toBe(254);

    // Filtering out an earlier day ("March Review") while browsing restores
    // June Milestone's +10px viewportOffset (254 -> 158) despite overflow-anchor:none.
    view.rerender(
      <InfiniteAgendaHarness
        allItems={items.filter((item) => item.rowId !== "mar")}
        deferred
        flushQueryRef={flushQueryRef}
        todayIso="2026-12-01"
      />,
    );
    expect((juneSection?.offsetTop ?? 0) - frame.scrollTop).toBe(10);
    expect(frame.scrollTop).toBe(158);
  } finally {
    restoreLayout();
  }
  const probe = document.createElement("section");
  probe.className = "calendar-agenda";
  expect(probe.clientHeight).toBe(0);
});
