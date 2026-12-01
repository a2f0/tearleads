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
  createInitialCalendarAgendaState,
  transitionCalendarAgendaState,
} from "../model/calendarAgendaMachine";
import { buildCalendarAgendaModel } from "../model/calendarAgendaModel";
import { ALL_CALENDAR_DATES_RANGE } from "../model/calendarRange";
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

test("mounting hidden (awaiting-layout) ignores boundary wheel until ResizeObserver pins Today, then shifts window on boundary wheel", async () => {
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
        ? 12000
        : 0;
    },
  });

  const observed = { status: "", windowCenterDate: "" };

  function HiddenMountHarness(props: { readonly isAllEventsLoaded?: boolean }) {
    const { isAllEventsLoaded = true } = props;
    const [state, dispatchAgenda] = useReducer(
      transitionCalendarAgendaState,
      "2026-12-01",
      createInitialCalendarAgendaState,
    );
    observed.status = state.status;
    observed.windowCenterDate = state.windowCenterDate;
    const agendaModel = useMemo(
      () =>
        buildCalendarAgendaModel({
          calendarColorByLocalId: new Map([[SAMPLE_SOURCE.localId, "blue"]]),
          items: [
            makeItem("daily", "Daily Standup", "2026-06-01", {
              repeat: "daily",
              repeatUntil: "2027-06-01",
            }),
          ],
          todayIso: "2026-12-01",
          windowCenterDate: state.windowCenterDate,
        }),
      [state.windowCenterDate],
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
        isAllEventsLoaded,
        state,
      }),
      [agendaModel, isAllEventsLoaded, state],
    );
    return (
      <div>
        <button
          onClick={() => dispatchAgenda({ type: "query-failed" })}
          type="button"
        >
          Fail Query
        </button>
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
      </div>
    );
  }

  try {
    // First load fails before data arrives -> enters awaiting-data (preserving Today target),
    // then a background refresh completes (isAllEventsLoaded = true) -> enters awaiting-layout!
    const view = render(<HiddenMountHarness isAllEventsLoaded={false} />);
    const frame = view.getByRole("region", { name: "Agenda" });
    fireEvent.click(view.getByRole("button", { name: "Fail Query" }));
    expect(observed.status).toBe("awaiting-data");

    view.rerender(<HiddenMountHarness isAllEventsLoaded={true} />);
    await waitFor(() => {
      expect(frame.scrollTop).toBe(72);
      expect(observed.status).toBe("awaiting-layout");
    });

    // While hidden (awaiting-layout), boundary wheel-up at scrollTop = 0 MUST NOT
    // shift windowCenterDate or drop the pending Today pin!
    frame.scrollTop = 0;
    fireEvent.wheel(frame, { deltaY: -40 });
    expect(observed.status).toBe("awaiting-layout");
    expect(observed.windowCenterDate).toBe("2026-12-01");

    // Pane becomes visible -> ResizeObserver fires and Today (index 60 -> 72 + 60 * 96 = 5832) pins to top!
    layoutVisible = true;
    act(() => {
      resizeCallback?.(
        [{ target: frame } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    });
    await waitFor(() => {
      expect(frame.scrollTop).toBe(72 + 60 * 96);
      expect(observed.status).toBe("browsing");
    });

    // Now in browsing, wheel-up while clamped at scrollTop = 0 shifts windowCenterDate backward!
    frame.scrollTop = 0;
    fireEvent.wheel(frame, { deltaY: -40 });
    await waitFor(() => {
      expect(observed.windowCenterDate < "2026-12-01").toBe(true);
    });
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

test("manual user scroll during awaiting-data transitions to browsing so later data arrival does not yank scroll", () => {
  const observed = { status: "" };
  function AwaitingDataScrollHarness(props: {
    readonly isAllEventsLoaded: boolean;
  }) {
    const [state, dispatchAgenda] = useReducer(
      transitionCalendarAgendaState,
      "2026-12-01",
      createInitialCalendarAgendaState,
    );
    observed.status = state.status;
    const agendaModel = useMemo(
      () =>
        buildCalendarAgendaModel({
          calendarColorByLocalId: new Map([[SAMPLE_SOURCE.localId, "blue"]]),
          items: [makeItem("one", "Event", "2026-12-01")],
          todayIso: "2026-12-01",
          windowCenterDate: state.windowCenterDate,
        }),
      [state.windowCenterDate],
    );
    const sourcesByLocalId = useMemo(
      () => new Map([[SAMPLE_SOURCE.localId, SAMPLE_SOURCE]]),
      [],
    );
    const infinite = useMemo(
      () => ({
        days: agendaModel.days,
        dispatchAgenda,
        hasEarlierDays: false,
        hasLaterDays: false,
        isAllEventsLoaded: props.isAllEventsLoaded,
        state,
      }),
      [agendaModel, props.isAllEventsLoaded, state],
    );
    return (
      <div>
        <button
          onClick={() => dispatchAgenda({ type: "query-failed" })}
          type="button"
        >
          Fail Query
        </button>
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
      </div>
    );
  }

  const view = render(<AwaitingDataScrollHarness isAllEventsLoaded={false} />);
  const frame = view.getByRole("region", { name: "Agenda" });
  fireEvent.click(view.getByRole("button", { name: "Fail Query" }));
  expect(observed.status).toBe("awaiting-data");

  frame.scrollTop = 40;
  fireEvent.scroll(frame);
  expect(observed.status).toBe("browsing");

  view.rerender(<AwaitingDataScrollHarness isAllEventsLoaded={true} />);
  expect(frame.scrollTop).toBe(40);
});
