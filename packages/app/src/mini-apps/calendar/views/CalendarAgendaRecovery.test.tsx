import { afterEach, expect, test } from "bun:test";
import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { useMemo, useReducer } from "react";
import {
  ALL_CALENDAR_DATES_RANGE,
  createInitialCalendarAgendaState,
  transitionCalendarAgendaState,
} from "../model/calendarAgendaMachine";
import { buildCalendarAgendaModel } from "../model/calendarAgendaModel";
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

function makeItem(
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

test("mounting hidden (awaiting-layout) pins Today on first ResizeObserver measurement and supports boundary wheel horizon extension", async () => {
  let layoutVisible = false;
  let resizeCallback: ResizeObserverCallback | null = null;
  const OriginalResizeObserver = globalThis.ResizeObserver;
  class TrackingResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      resizeCallback = callback;
    }
    disconnect() {}
    observe() {}
    unobserve() {}
  }
  globalThis.ResizeObserver = TrackingResizeObserver;

  const saved = (
    ["clientHeight", "offsetHeight", "offsetTop", "scrollHeight"] as const
  ).map(
    (prop) =>
      [
        prop,
        Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop),
      ] as const,
  );
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return layoutVisible && this.classList.contains("calendar-agenda")
        ? 300
        : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      if (!layoutVisible) return 0;
      if (this.hasAttribute("data-agenda-day")) return 80;
      if (this.classList.contains("calendar-agenda-days")) {
        const count = this.querySelectorAll("[data-agenda-day]").length;
        return count * 80 + Math.max(0, count - 1) * 16;
      }
      return 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "offsetTop", {
    configurable: true,
    get(this: HTMLElement) {
      if (!layoutVisible || !this.hasAttribute("data-agenda-day")) return 0;
      const siblings = Array.from(
        this.parentElement?.querySelectorAll("[data-agenda-day]") ?? [],
      );
      return 72 + Math.max(0, siblings.indexOf(this)) * 96;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return layoutVisible && this.classList.contains("calendar-agenda")
        ? 720
        : 0;
    },
  });

  const observed: { horizonStart: string } = { horizonStart: "" };

  function HiddenMountHarness() {
    const [state, dispatchAgenda] = useReducer(
      transitionCalendarAgendaState,
      "2026-12-01",
      createInitialCalendarAgendaState,
    );
    observed.horizonStart = state.horizonStart;
    const agendaModel = useMemo(
      () =>
        buildCalendarAgendaModel({
          calendarColorByLocalId: new Map([[SAMPLE_SOURCE.localId, "blue"]]),
          horizonEnd: state.horizonEnd,
          horizonStart: state.horizonStart,
          items: [
            makeItem("bday", "Birthday", "1990-05-14", { repeat: "yearly" }),
          ],
          todayIso: "2026-12-01",
        }),
      [state.horizonEnd, state.horizonStart],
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
    return (
      <CalendarAgendaView
        entriesByDay={agendaModel.entriesByDay}
        infinite={infinite}
        onDateContextMenu={() => undefined}
        onOpenEntry={() => undefined}
        rangeEnd={ALL_CALENDAR_DATES_RANGE.rangeEnd}
        rangeStart={ALL_CALENDAR_DATES_RANGE.rangeStart}
        sourcesByLocalId={sourcesByLocalId}
        todayIso="2026-12-01"
      />
    );
  }

  try {
    const view = render(<HiddenMountHarness />);
    const frame = view.getByRole("region", { name: "Agenda" });
    await waitFor(() => expect(frame.scrollTop).toBe(72));

    // Pane becomes visible -> ResizeObserver fires and Today (index 1 after
    // 2026-05-14 -> offsetTop 168) pins to the top!
    layoutVisible = true;
    act(() => {
      resizeCallback?.(
        [{ target: frame } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    });
    await waitFor(() => expect(frame.scrollTop).toBe(168));

    // Wheel-up while clamped at scrollTop = 0 extends recurring horizonStart back a year!
    frame.scrollTop = 0;
    fireEvent.wheel(frame, { deltaY: -40 });
    await waitFor(() => expect(observed.horizonStart).toBe("2024-12-01"));
  } finally {
    globalThis.ResizeObserver = OriginalResizeObserver;
    for (const [prop, descriptor] of saved) {
      if (descriptor) {
        Object.defineProperty(HTMLElement.prototype, prop, descriptor);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, prop);
      }
    }
  }
});
