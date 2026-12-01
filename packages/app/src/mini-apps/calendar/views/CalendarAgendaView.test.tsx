import { afterEach, expect, test } from "bun:test";
import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useMemo, useReducer } from "react";
import { CALENDAR_LABELS } from "../labels";
import {
  type CalendarAgendaEvent,
  createInitialCalendarAgendaState,
  transitionCalendarAgendaState,
} from "../model/calendarAgendaMachine";
import {
  AGENDA_FUTURE_ACTIVE_DAYS,
  AGENDA_PAST_ACTIVE_DAYS,
  buildCalendarAgendaModel,
} from "../model/calendarAgendaModel";
import { ALL_CALENDAR_DATES_RANGE } from "../model/calendarRange";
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
        items,
        todayIso,
        windowCenterDate: state.windowCenterDate,
      }),
    [items, state.windowCenterDate, todayIso],
  );
  const sourcesByLocalId = useMemo(
    () => new Map([[SAMPLE_SOURCE.localId, SAMPLE_SOURCE]]),
    [],
  );
  const infinite = useMemo(
    () => ({
      days: agendaModel.days,
      dispatchAgenda,
      hasEarlierDays: agendaModel.hasEarlierDays,
      hasLaterDays: agendaModel.hasLaterDays,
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

test("Agenda renders sparse multi-year events immediately with Today pinned at top and preserves anchor on filter changes", async () => {
  const restoreLayout = installAgendaLayoutMock();
  const dispatchRef: {
    current: ((event: CalendarAgendaEvent) => void) | null;
  } = { current: null };

  try {
    const items: CalendarItemRow[] = [
      makeCalendarItem("2020", "2020 Archive", "2020-03-15"),
      makeCalendarItem("nov", "November Retro", "2026-11-20"),
      makeCalendarItem("2035", "Passport Renewal", "2035-06-14"),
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

    expect(view.getByText("2020 Archive")).toBeTruthy();
    expect(view.getByText("November Retro")).toBeTruthy();
    expect(view.getByText("Passport Renewal")).toBeTruthy();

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

    // Scroll to Passport Renewal in June 2035 -> heading tracks June 2035.
    const passportSection = frame.querySelector<HTMLElement>(
      '[data-agenda-day="2035-06-14"]',
    );
    frame.scrollTop = passportSection?.offsetTop ?? 0;
    fireEvent.scroll(frame);
    expect(view.getByTestId("toolbar-heading").textContent).toBe("June 2035");

    // Filtering out an earlier event ("November Retro") keeps Passport Renewal anchored at 0px.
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

test("Agenda caps rendered DOM days at <= 121 on dense series and shifts window backward and forward without pixel jumps", async () => {
  const restoreLayout = installAgendaLayoutMock();
  const maxActiveDays = AGENDA_PAST_ACTIVE_DAYS + 1 + AGENDA_FUTURE_ACTIVE_DAYS;

  try {
    const items: CalendarItemRow[] = [
      makeCalendarItem("daily", "Daily Standup", "2026-06-01", {
        repeat: "daily",
        repeatUntil: "2027-06-01",
      }),
    ];

    const view = render(
      <AllEventsAgendaHarness items={items} todayIso="2026-12-01" />,
    );
    const frame = view.getByRole("region", { name: "Agenda" });

    await waitFor(() => {
      const todaySection = frame.querySelector<HTMLElement>(
        '[data-agenda-day="2026-12-01"]',
      );
      expect(frame.scrollTop).toBe(todaySection?.offsetTop ?? -1);
    });
    expect(frame.querySelectorAll("[data-agenda-day]")).toHaveLength(
      maxActiveDays,
    );
    expect(frame.querySelector('[data-agenda-day="2026-10-02"]')).toBeTruthy();
    expect(frame.querySelector('[data-agenda-day="2026-09-15"]')).toBeNull();

    // Scroll near the top: 2026-10-03 is index 1 (offsetTop = 72 + 96 = 168).
    // At scrollTop = 196, 2026-10-03 has viewportOffset = 168 - 196 = -28px.
    frame.scrollTop = 196;
    fireEvent.scroll(frame);

    await waitFor(() => {
      expect(
        frame.querySelector('[data-agenda-day="2026-09-15"]'),
      ).toBeTruthy();
    });
    expect(frame.querySelectorAll("[data-agenda-day]")).toHaveLength(
      maxActiveDays,
    );
    const oct3AfterBackShift = frame.querySelector<HTMLElement>(
      '[data-agenda-day="2026-10-03"]',
    );
    expect((oct3AfterBackShift?.offsetTop ?? 0) - frame.scrollTop).toBe(-28);

    // Scroll near the bottom of the shifted window (ends at 2026-12-21):
    // 2026-12-20 is index 119; set scrollTop = octOffset + 12px -> viewportOffset = -12px.
    const dec20Before = frame.querySelector<HTMLElement>(
      '[data-agenda-day="2026-12-20"]',
    );
    frame.scrollTop = (dec20Before?.offsetTop ?? 0) + 12;
    fireEvent.scroll(frame);

    await waitFor(() => {
      expect(
        frame.querySelector('[data-agenda-day="2027-01-25"]'),
      ).toBeTruthy();
    });
    expect(frame.querySelectorAll("[data-agenda-day]")).toHaveLength(
      maxActiveDays,
    );
    const dec20After = frame.querySelector<HTMLElement>(
      '[data-agenda-day="2026-12-20"]',
    );
    expect((dec20After?.offsetTop ?? 0) - frame.scrollTop).toBe(-12);
  } finally {
    restoreLayout();
  }
});
