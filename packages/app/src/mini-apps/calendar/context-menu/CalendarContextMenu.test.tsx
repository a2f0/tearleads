import { afterEach, expect, test } from "bun:test";
import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { CALENDAR_LABELS } from "../labels";
import type { CalendarRenderedOccurrence } from "../model/calendarViewModel";
import { CalendarMiniMonth } from "../sidebar/CalendarMiniMonth";
import { CalendarAgendaView } from "../views/CalendarAgendaView";
import { CalendarMonthView } from "../views/CalendarMonthView";
import { CalendarTimeGrid } from "../views/CalendarTimeGrid";
import {
  CalendarContextMenuLayer,
  type CalendarContextMenuState,
  type CalendarDateContextMenuHandler,
  useCalendarContextMenu,
} from "./CalendarContextMenu";

afterEach(() => cleanup());

function CalendarContextMenuLayerHarness(params: {
  readonly canCreateCalendar?: boolean;
  readonly contextMenu: CalendarContextMenuState;
  readonly hasWritableCalendar?: boolean;
  readonly onCreateCalendar?: () => void;
  readonly onCreateEvent?: (dateIso: string, startTime: string | null) => void;
}) {
  const [contextMenu, setContextMenu] =
    useState<CalendarContextMenuState | null>(params.contextMenu);

  return (
    <CalendarContextMenuLayer
      canCreateCalendar={params.canCreateCalendar ?? true}
      closeContextMenu={() => setContextMenu(null)}
      contextMenu={contextMenu}
      hasWritableCalendar={params.hasWritableCalendar ?? true}
      onCreateCalendar={params.onCreateCalendar ?? (() => undefined)}
      onCreateEvent={params.onCreateEvent ?? (() => undefined)}
    />
  );
}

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

function makeOccurrence(
  id: string,
  title: string,
  dateIso: string,
  startTime: string | null = null,
): CalendarRenderedOccurrence {
  const allDay = startTime === null;
  const endTime = startTime ? "11:00" : null;
  const item: CalendarItemRow = {
    allDay,
    calendarColor: "blue",
    canWrite: true,
    category: "event",
    containerId: "root-1",
    documentId: null,
    documentKind: "calendar",
    documentTitle: "Personal",
    endDate: dateIso,
    endTime,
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
    startTime,
    timeZone: null,
    title,
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
  return {
    colorCssVar: "var(--calendar-blue)",
    occurrence: {
      allDay,
      endDate: dateIso,
      endTime,
      item,
      occurrenceDate: dateIso,
      occurrenceKey: `cal-1:event:${id}:${dateIso}`,
      startDate: dateIso,
      startTime,
    },
  };
}

function getOpenMenu(baseElement: HTMLElement): HTMLElement {
  const menu = baseElement.querySelector<HTMLElement>(".menu");
  if (!menu) throw new Error("Expected context menu to be open.");
  return menu;
}

function clickCreateEventFromMenu(baseElement: HTMLElement): void {
  fireEvent.click(
    within(getOpenMenu(baseElement)).getByRole("button", {
      name: CALENDAR_LABELS.createEventAction,
    }),
  );
}

test("context menu creates an event at the targeted date and optional start time", () => {
  const calls: Array<{ dateIso: string; startTime: string | null }> = [];
  const view = render(
    <CalendarContextMenuLayerHarness
      contextMenu={{
        id: { dateIso: "2026-12-15", startTime: "14:00" },
        position: { x: 40, y: 60 },
      }}
      onCreateEvent={(dateIso, startTime) => {
        calls.push({ dateIso, startTime });
      }}
    />,
  );

  const menu = within(getOpenMenu(view.baseElement));
  expect(
    menu.queryByRole("button", { name: CALENDAR_LABELS.createCalendarAction }),
  ).toBeNull();
  clickCreateEventFromMenu(view.baseElement);

  expect(calls).toEqual([{ dateIso: "2026-12-15", startTime: "14:00" }]);
  expect(view.baseElement.querySelector(".menu")).toBeNull();
});

test("context menu disables New Event and offers New Calendar when no writable calendar exists", () => {
  let createCalendarCalls = 0;
  let createEventCalls = 0;
  const view = render(
    <CalendarContextMenuLayerHarness
      canCreateCalendar
      contextMenu={{
        id: { dateIso: "2026-12-15", startTime: null },
        position: { x: 20, y: 30 },
      }}
      hasWritableCalendar={false}
      onCreateCalendar={() => {
        createCalendarCalls += 1;
      }}
      onCreateEvent={() => {
        createEventCalls += 1;
      }}
    />,
  );

  const menu = within(getOpenMenu(view.baseElement));
  const newEventBtn = menu.getByRole<HTMLButtonElement>("button", {
    name: CALENDAR_LABELS.createEventAction,
  });
  expect(newEventBtn.disabled).toBe(true);
  fireEvent.click(newEventBtn);
  expect(createEventCalls).toBe(0);

  fireEvent.click(
    menu.getByRole("button", { name: CALENDAR_LABELS.createCalendarAction }),
  );
  expect(createCalendarCalls).toBe(1);
  expect(view.baseElement.querySelector(".menu")).toBeNull();
});

test("context menu omits New Calendar when no writable folder exists", () => {
  const view = render(
    <CalendarContextMenuLayerHarness
      canCreateCalendar={false}
      contextMenu={{
        id: { dateIso: "2026-12-15", startTime: null },
        position: { x: 20, y: 30 },
      }}
      hasWritableCalendar={false}
    />,
  );

  const menu = within(getOpenMenu(view.baseElement));
  expect(
    menu.getByRole<HTMLButtonElement>("button", {
      name: CALENDAR_LABELS.createEventAction,
    }).disabled,
  ).toBe(true);
  expect(
    menu.queryByRole("button", { name: CALENDAR_LABELS.createCalendarAction }),
  ).toBeNull();
});

function ContextMenuViewShell(params: {
  readonly children: (
    onDateContextMenu: CalendarDateContextMenuHandler,
  ) => ReactNode;
  readonly hasWritableCalendar?: boolean;
  readonly onCreateEvent: (dateIso: string, startTime: string | null) => void;
}) {
  const menu = useCalendarContextMenu();
  return (
    <>
      {params.children(menu.handleDateContextMenu)}
      <CalendarContextMenuLayer
        canCreateCalendar
        closeContextMenu={menu.closeContextMenu}
        contextMenu={menu.contextMenu}
        hasWritableCalendar={params.hasWritableCalendar ?? true}
        onCreateCalendar={() => undefined}
        onCreateEvent={params.onCreateEvent}
      />
    </>
  );
}

test("Month view right-click opens date menu for cells and ignores weekday headers and event chips", () => {
  const created: Array<{ dateIso: string; startTime: string | null }> = [];
  const monthEntries = new Map<string, CalendarRenderedOccurrence[]>([
    [
      "2026-12-18",
      [
        makeOccurrence("e1", "Morning Standup", "2026-12-18"),
        makeOccurrence("e2", "Design Review", "2026-12-18"),
        makeOccurrence("e3", "Lunch", "2026-12-18"),
        makeOccurrence("e4", "Retro", "2026-12-18"),
      ],
    ],
  ]);

  const view = render(
    <ContextMenuViewShell
      onCreateEvent={(dateIso, startTime) =>
        created.push({ dateIso, startTime })
      }
    >
      {(onDateContextMenu) => (
        <CalendarMonthView
          anchorDate="2026-12-01"
          canCreateEvent
          entriesByDay={monthEntries}
          onCreateAtDate={() => undefined}
          onDateContextMenu={onDateContextMenu}
          onOpenDay={() => undefined}
          onOpenEntry={() => undefined}
          todayIso="2026-12-01"
          weekStartsOn={0}
        />
      )}
    </ContextMenuViewShell>,
  );

  // Weekday headers, event chips, and "+1 more" do not open the date menu.
  fireEvent.contextMenu(view.getByText("Mon"), { clientX: 50, clientY: 20 });
  expect(view.baseElement.querySelector(".menu")).toBeNull();
  fireEvent.contextMenu(view.getByRole("button", { name: "Morning Standup" }), {
    clientX: 120,
    clientY: 165,
  });
  expect(view.baseElement.querySelector(".menu")).toBeNull();
  fireEvent.contextMenu(view.getByRole("button", { name: "+1 more" }), {
    clientX: 120,
    clientY: 195,
  });
  expect(view.baseElement.querySelector(".menu")).toBeNull();

  // Right-clicking a date cell or day number button targets that exact date.
  const cell = view.container.querySelector<HTMLElement>(
    '.calendar-month-cell[data-date="2026-12-18"]',
  );
  if (!cell) throw new Error("Expected month cell for 2026-12-18.");
  fireEvent.contextMenu(cell, { clientX: 120, clientY: 160 });
  clickCreateEventFromMenu(view.baseElement);

  fireEvent.contextMenu(view.getByRole("button", { name: "View 2026-12-22" }), {
    clientX: 140,
    clientY: 180,
  });
  clickCreateEventFromMenu(view.baseElement);

  // Keyboard context-menu activation on "+" anchors to that button.
  const addButton = view.getByRole("button", {
    name: "Add event on 2026-12-23",
  });
  addButton.getBoundingClientRect = () =>
    ({
      bottom: 245,
      height: 20,
      left: 310,
      right: 330,
      toJSON: () => ({}),
      top: 225,
      width: 20,
      x: 310,
      y: 225,
    }) satisfies DOMRect;
  fireEvent.contextMenu(addButton, { clientX: 0, clientY: 0 });
  const anchoredMenu = getOpenMenu(view.baseElement);
  expect(anchoredMenu.style.left).toBe("310px");
  expect(anchoredMenu.style.top).toBe("245px");
  clickCreateEventFromMenu(view.baseElement);

  expect(created).toEqual([
    { dateIso: "2026-12-18", startTime: null },
    { dateIso: "2026-12-22", startTime: null },
    { dateIso: "2026-12-23", startTime: null },
  ]);
});

test("TimeGrid right-click targets day headers, all-day cells, and timed slots in Week and Day views", () => {
  const created: Array<{ dateIso: string; startTime: string | null }> = [];
  const timeGridEntries = new Map<string, CalendarRenderedOccurrence[]>([
    [
      "2026-12-01",
      [
        makeOccurrence("allday", "Holiday", "2026-12-01"),
        makeOccurrence("timed", "Architecture Sync", "2026-12-01", "10:00"),
      ],
    ],
  ]);
  const renderGrid = (canCreateEvent: boolean, withOpenDay: boolean) =>
    render(
      <ContextMenuViewShell
        hasWritableCalendar={canCreateEvent}
        onCreateEvent={(dateIso, startTime) =>
          created.push({ dateIso, startTime })
        }
      >
        {(onDateContextMenu) => (
          <CalendarTimeGrid
            canCreateEvent={canCreateEvent}
            days={["2026-12-01", "2026-12-02"]}
            entriesByDay={timeGridEntries}
            label="Time grid"
            onCreateAtSlot={() => undefined}
            onDateContextMenu={onDateContextMenu}
            onOpenDay={withOpenDay ? () => undefined : undefined}
            onOpenEntry={() => undefined}
            todayIso="2026-12-01"
          />
        )}
      </ContextMenuViewShell>,
    );

  const weekView = renderGrid(true, true);

  // Hour gutter label and existing events do not open the date context menu.
  fireEvent.contextMenu(weekView.getByText("09:00"), {
    clientX: 10,
    clientY: 90,
  });
  expect(weekView.baseElement.querySelector(".menu")).toBeNull();
  fireEvent.contextMenu(weekView.getByRole("button", { name: "Holiday" }), {
    clientX: 110,
    clientY: 60,
  });
  expect(weekView.baseElement.querySelector(".menu")).toBeNull();
  fireEvent.contextMenu(
    weekView.getByRole("button", { name: /Architecture Sync/u }),
    { clientX: 110, clientY: 200 },
  );
  expect(weekView.baseElement.querySelector(".menu")).toBeNull();

  // Timed slot passes dateIso + startTime; all-day cell & header pass null.
  fireEvent.contextMenu(
    weekView.getByRole("button", { name: "Add event on 2026-12-02 at 11:00" }),
    { clientX: 200, clientY: 220 },
  );
  clickCreateEventFromMenu(weekView.baseElement);

  const allDayCell = weekView.container.querySelector<HTMLElement>(
    '.calendar-timegrid-allday-cell[data-date="2026-12-01"]',
  );
  if (!allDayCell) throw new Error("Expected all-day cell.");
  fireEvent.contextMenu(allDayCell, { clientX: 110, clientY: 60 });
  clickCreateEventFromMenu(weekView.baseElement);

  const weekHead = weekView.container.querySelector<HTMLElement>(
    'button.calendar-timegrid-day-head[data-date="2026-12-02"]',
  );
  if (!weekHead) throw new Error("Expected week day header button.");
  fireEvent.contextMenu(weekHead, { clientX: 180, clientY: 30 });
  clickCreateEventFromMenu(weekView.baseElement);

  cleanup();

  // Day view static header is non-disabled and still opens the menu.
  const dayView = renderGrid(true, false);
  const staticHead = dayView.container.querySelector<HTMLElement>(
    'div.calendar-timegrid-day-head--static[data-date="2026-12-01"]',
  );
  if (!staticHead) throw new Error("Expected static day header.");
  fireEvent.contextMenu(staticHead, { clientX: 100, clientY: 30 });
  clickCreateEventFromMenu(dayView.baseElement);

  expect(created).toEqual([
    { dateIso: "2026-12-02", startTime: "11:00" },
    { dateIso: "2026-12-01", startTime: null },
    { dateIso: "2026-12-02", startTime: null },
    { dateIso: "2026-12-01", startTime: null },
  ]);

  cleanup();

  // Without writable calendars, right-clicking a day column still offers New Calendar.
  const readOnlyView = renderGrid(false, false);
  const dayCol = readOnlyView.container.querySelector<HTMLElement>(
    '.calendar-timegrid-day-col[data-date="2026-12-01"]',
  );
  if (!dayCol) throw new Error("Expected day column.");
  fireEvent.contextMenu(dayCol, { clientX: 120, clientY: 160 });
  const roMenu = within(getOpenMenu(readOnlyView.baseElement));
  expect(
    roMenu.getByRole<HTMLButtonElement>("button", {
      name: CALENDAR_LABELS.createEventAction,
    }).disabled,
  ).toBe(true);
  expect(
    roMenu.getByRole<HTMLButtonElement>("button", {
      name: CALENDAR_LABELS.createCalendarAction,
    }).disabled,
  ).toBe(false);
});

test("Agenda view and Mini-Month right-click open date menu without triggering selection", () => {
  const created: Array<{ dateIso: string; startTime: string | null }> = [];
  const selectedDates: string[] = [];

  const view = render(
    <ContextMenuViewShell
      onCreateEvent={(dateIso, startTime) =>
        created.push({ dateIso, startTime })
      }
    >
      {(onDateContextMenu) => (
        <>
          <CalendarMiniMonth
            anchorDate="2026-12-01"
            onDateContextMenu={onDateContextMenu}
            onSelectDate={(dateIso) => selectedDates.push(dateIso)}
            todayIso="2026-12-01"
            weekStartsOn={0}
          />
          <CalendarAgendaView
            entriesByDay={
              new Map([
                [
                  "2026-12-10",
                  [makeOccurrence("e1", "Team Lunch", "2026-12-10")],
                ],
              ])
            }
            onDateContextMenu={onDateContextMenu}
            onOpenEntry={() => undefined}
            rangeEnd="2026-12-30"
            rangeStart="2026-12-01"
            sourcesByLocalId={new Map([[SAMPLE_SOURCE.localId, SAMPLE_SOURCE]])}
            todayIso="2026-12-01"
          />
        </>
      )}
    </ContextMenuViewShell>,
  );

  // Mini-month date right-click opens menu without calling onSelectDate.
  fireEvent.contextMenu(view.getByRole("button", { name: "2026-12-25" }), {
    clientX: 40,
    clientY: 80,
  });
  clickCreateEventFromMenu(view.baseElement);

  // Agenda event row does not open the date menu, while the day heading does.
  fireEvent.contextMenu(view.getByRole("button", { name: /Team Lunch/u }), {
    clientX: 160,
    clientY: 160,
  });
  expect(view.baseElement.querySelector(".menu")).toBeNull();

  const agendaDay = view.container.querySelector<HTMLElement>(
    '.calendar-agenda-day-heading[data-date="2026-12-10"]',
  );
  if (!agendaDay) throw new Error("Expected agenda day heading.");
  fireEvent.contextMenu(agendaDay, { clientX: 160, clientY: 120 });
  clickCreateEventFromMenu(view.baseElement);

  expect(selectedDates).toEqual([]);
  expect(created).toEqual([
    { dateIso: "2026-12-25", startTime: null },
    { dateIso: "2026-12-10", startTime: null },
  ]);
});
