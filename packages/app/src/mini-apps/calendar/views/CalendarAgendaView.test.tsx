import { afterEach, expect, test } from "bun:test";
import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useMemo, useReducer } from "react";
import { CALENDAR_LABELS } from "../labels";
import {
  ALL_CALENDAR_DATES_RANGE,
  type CalendarAgendaEvent,
  createInitialCalendarAgendaState,
  transitionCalendarAgendaState,
} from "../model/calendarAgendaMachine";
import { buildCalendarAgendaModel } from "../model/calendarAgendaModel";
import { formatCalendarHeading } from "../model/calendarViewModel";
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
  overrides: Partial<CalendarItemRow> = {},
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
    ...overrides,
  };
}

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

function AllEventsAgendaHarness(params: {
  readonly items: ReadonlyArray<CalendarItemRow>;
  readonly onDispatchRef?: {
    current: ((event: CalendarAgendaEvent) => void) | null;
  };
  readonly todayIso: string;
}) {
  const { items, onDispatchRef, todayIso } = params;
  const [state, dispatchAgenda] = useReducer(
    transitionCalendarAgendaState,
    todayIso,
    createInitialCalendarAgendaState,
  );
  if (onDispatchRef) {
    onDispatchRef.current = dispatchAgenda;
  }

  const agendaModel = useMemo(
    () =>
      buildCalendarAgendaModel({
        calendarColorByLocalId: new Map([[SAMPLE_SOURCE.localId, "blue"]]),
        horizonEnd: state.horizonEnd,
        horizonStart: state.horizonStart,
        items,
        todayIso,
      }),
    [items, state.horizonEnd, state.horizonStart, todayIso],
  );
  const sourcesByLocalId = useMemo(
    () => new Map([[SAMPLE_SOURCE.localId, SAMPLE_SOURCE]]),
    [],
  );
  const infinite = useMemo(
    () => ({
      canExtendBackward: agendaModel.canExtendBackward,
      canExtendForward: agendaModel.canExtendForward,
      dispatchAgenda,
      effectiveHorizonEnd: agendaModel.effectiveHorizonEnd,
      effectiveHorizonStart: agendaModel.effectiveHorizonStart,
      isAllEventsLoaded: true,
      state,
    }),
    [agendaModel, state],
  );
  const heading = formatCalendarHeading("agenda", state.anchorDate, 0);

  return (
    <div>
      <h2 data-testid="toolbar-heading">{heading}</h2>
      <CalendarAgendaView
        entriesByDay={agendaModel.entriesByDay}
        infinite={infinite}
        onDateContextMenu={() => undefined}
        onOpenEntry={() => undefined}
        rangeEnd={ALL_CALENDAR_DATES_RANGE.rangeEnd}
        rangeStart={ALL_CALENDAR_DATES_RANGE.rangeStart}
        sourcesByLocalId={sourcesByLocalId}
        todayIso={todayIso}
      />
    </div>
  );
}

test("Agenda renders all past and future events immediately with Today pinned at the top, extends recurring horizons without jump, and preserves anchor on filter changes", async () => {
  const restoreLayout = installAgendaLayoutMock();
  const dispatchRef: {
    current: ((event: CalendarAgendaEvent) => void) | null;
  } = { current: null };

  try {
    const items: CalendarItemRow[] = [
      // Distant past one-off event (6 years ago):
      makeCalendarItem("2020", "2020 Archive", "2020-03-15"),
      // Recent past one-off event:
      makeCalendarItem("nov", "November Retro", "2026-11-20"),
      // Today (2026-12-01) has NO events.
      // Distant future one-off expiration (9 years ahead):
      makeCalendarItem("2035", "Passport Renewal", "2035-06-14"),
      // Yearly recurring series starting in 2018 (earlier than 2020):
      makeCalendarItem("anniv", "Annual Checkup", "2018-09-10", {
        repeat: "yearly",
      }),
    ];

    const view = render(
      <AllEventsAgendaHarness
        items={items}
        onDispatchRef={dispatchRef}
        todayIso="2026-12-01"
      />,
    );

    const frame = view.getByRole("region", { name: "Agenda" });

    // Every one-off event from 2020 through 2035 is IMMEDIATELY in the list on open!
    expect(view.getByText("2020 Archive")).toBeTruthy();
    expect(view.getByText("November Retro")).toBeTruthy();
    expect(view.getByText("Passport Renewal")).toBeTruthy();

    // Today renders its day heading and muted "No events" placeholder, pinned
    // right at the top of the viewport (frame.scrollTop === todaySection.offsetTop).
    const todaySection = frame.querySelector<HTMLElement>(
      '[data-agenda-day="2026-12-01"]',
    );
    expect(todaySection?.textContent).toContain("Today");
    expect(todaySection?.textContent).toContain(
      CALENDAR_LABELS.agendaTodayEmpty,
    );
    await waitFor(() => {
      expect(frame.scrollTop).toBe(todaySection?.offsetTop ?? -1);
    });
    expect(view.getByTestId("toolbar-heading").textContent).toBe(
      "December 2026",
    );

    // Scroll backward near 2020 Archive (first rendered day, at offsetTop 72):
    // At scrollTop = 100, 2020 Archive is at viewportOffset 72 - 100 = -28px.
    // Because Annual Checkup started in 2018 (< 2020-03-15), scrolling near the top
    // extends the recurrence horizon back 1 year to include 2019-09-10 (+96px above),
    // while keeping 2020 Archive anchored at exact -28px AND keeping 2035 at the bottom!
    frame.scrollTop = 100;
    fireEvent.scroll(frame);

    const archive2020 = frame.querySelector<HTMLElement>(
      '[data-agenda-day="2020-03-15"]',
    );
    expect(frame.querySelector('[data-agenda-day="2019-09-10"]')).toBeTruthy();
    expect(view.getByText("Passport Renewal")).toBeTruthy();
    expect((archive2020?.offsetTop ?? 0) - frame.scrollTop).toBe(-28);
    expect(view.getByTestId("toolbar-heading").textContent).toBe("March 2020");

    // Scroll all the way down to Passport Renewal in June 2035 -> heading tracks June 2035
    // AND recurring Annual Checkup expands forward into 2036!
    const passportSection = frame.querySelector<HTMLElement>(
      '[data-agenda-day="2035-06-14"]',
    );
    frame.scrollTop = passportSection?.offsetTop ?? 0;
    fireEvent.scroll(frame);
    expect(view.getByTestId("toolbar-heading").textContent).toBe("June 2035");
    expect(frame.querySelector('[data-agenda-day="2035-09-10"]')).toBeTruthy();

    // Filtering out an earlier event ("November Retro") keeps Passport Renewal anchored.
    view.rerender(
      <AllEventsAgendaHarness
        items={items.filter((item) => item.rowId !== "nov")}
        onDispatchRef={dispatchRef}
        todayIso="2026-12-01"
      />,
    );
    expect((passportSection?.offsetTop ?? 0) - frame.scrollTop).toBe(0);

    // Navigating back to Today snaps scrollTop straight onto Today's section.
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
  const probe = document.createElement("section");
  probe.className = "calendar-agenda";
  expect(probe.clientHeight).toBe(0);
});
