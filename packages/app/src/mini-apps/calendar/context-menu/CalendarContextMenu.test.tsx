import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { useState } from "react";
import { CALENDAR_LABELS } from "../labels";
import {
  CalendarContextMenuLayer,
  type CalendarContextMenuState,
} from "./CalendarContextMenu";

afterEach(() => cleanup());

function CalendarContextMenuLayerHarness(params: {
  readonly canCreateCalendar?: boolean;
  readonly contextMenu: CalendarContextMenuState;
  readonly hasWritableCalendar?: boolean;
  readonly modalOpen?: boolean;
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
      modalOpen={params.modalOpen ?? false}
      onCreateCalendar={params.onCreateCalendar ?? (() => undefined)}
      onCreateEvent={params.onCreateEvent ?? (() => undefined)}
    />
  );
}

function getOpenMenu(baseElement: HTMLElement): HTMLElement {
  const menu = baseElement.querySelector<HTMLElement>(".menu");
  if (!menu) throw new Error("Expected context menu to be open.");
  return menu;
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
  fireEvent.click(
    menu.getByRole("button", { name: CALENDAR_LABELS.createEventAction }),
  );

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

test("context menu disables New Event and New Calendar while a modal is open", () => {
  let createEventCalls = 0;
  let createCalendarCalls = 0;
  const writableView = render(
    <CalendarContextMenuLayerHarness
      contextMenu={{
        id: { dateIso: "2026-12-15", startTime: null },
        position: { x: 20, y: 30 },
      }}
      hasWritableCalendar
      modalOpen
      onCreateEvent={() => {
        createEventCalls += 1;
      }}
    />,
  );
  const writableBtn = within(
    getOpenMenu(writableView.baseElement),
  ).getByRole<HTMLButtonElement>("button", {
    name: CALENDAR_LABELS.createEventAction,
  });
  expect(writableBtn.disabled).toBe(true);
  fireEvent.click(writableBtn);
  expect(createEventCalls).toBe(0);

  cleanup();

  const emptyView = render(
    <CalendarContextMenuLayerHarness
      canCreateCalendar
      contextMenu={{
        id: { dateIso: "2026-12-15", startTime: null },
        position: { x: 20, y: 30 },
      }}
      hasWritableCalendar={false}
      modalOpen
      onCreateCalendar={() => {
        createCalendarCalls += 1;
      }}
    />,
  );
  const newCalBtn = within(
    getOpenMenu(emptyView.baseElement),
  ).getByRole<HTMLButtonElement>("button", {
    name: CALENDAR_LABELS.createCalendarAction,
  });
  expect(newCalBtn.disabled).toBe(true);
  fireEvent.click(newCalBtn);
  expect(createCalendarCalls).toBe(0);
});
