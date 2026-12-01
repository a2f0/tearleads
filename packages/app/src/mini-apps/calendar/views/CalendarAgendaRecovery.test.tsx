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
import {
  type CalendarAgendaEvent,
  createInitialCalendarAgendaState,
  transitionCalendarAgendaState,
} from "../model/calendarAgendaMachine";
import type { CalendarQueryState } from "../model/calendarQueryMachine";
import {
  buildCalendarDayEntries,
  type CalendarVisibleRange,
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

function makeItem(id: string, title: string, dateIso: string): CalendarItemRow {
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

function installLayoutMock() {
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
      return this.classList.contains("calendar-agenda") ? 300 : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      if (this.hasAttribute("data-agenda-day")) return 80;
      if (this.classList.contains("calendar-agenda-days")) {
        const count = this.querySelectorAll("[data-agenda-day]").length;
        return count * 80 + Math.max(0, count - 1) * 16;
      }
      return Number.parseFloat(this.style.height) || 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "offsetTop", {
    configurable: true,
    get(this: HTMLElement) {
      if (this.classList.contains("calendar-agenda-days")) return 72;
      if (!this.hasAttribute("data-agenda-day")) return 0;
      const siblings = Array.from(
        this.parentElement?.querySelectorAll("[data-agenda-day]") ?? [],
      );
      return 72 + Math.max(0, siblings.indexOf(this)) * 96;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLElement) {
      if (!this.classList.contains("calendar-agenda")) return 0;
      const count = this.querySelectorAll("[data-agenda-day]").length;
      return 72 + count * 80 + Math.max(0, count - 1) * 16 + 372;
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

test("after a failed forward extension, Today navigation still scrolls to Today", async () => {
  const restoreLayout = installLayoutMock();
  const controls: {
    dispatch: ((event: CalendarAgendaEvent) => void) | null;
    failPending: (() => void) | null;
    rangeStart: string;
  } = { dispatch: null, failPending: null, rangeStart: "" };

  function FailureHarness() {
    const [state, dispatchAgenda] = useReducer(
      transitionCalendarAgendaState,
      "2026-12-01",
      createInitialCalendarAgendaState,
    );
    controls.dispatch = dispatchAgenda;
    controls.rangeStart = state.rangeStart;

    const [loadedRange, setLoadedRange] = useState<CalendarVisibleRange>(
      () => ({
        rangeEnd: state.rangeEnd,
        rangeStart: state.rangeStart,
      }),
    );
    const [failedRange, setFailedRange] = useState<CalendarVisibleRange | null>(
      null,
    );
    const [queryStatus, setQueryStatus] =
      useState<CalendarQueryState["status"]>("ready");
    const pendingRef = useRef<CalendarVisibleRange | null>(null);

    useEffect(() => {
      if (
        loadedRange.rangeStart === state.rangeStart &&
        loadedRange.rangeEnd === state.rangeEnd
      ) {
        return;
      }
      pendingRef.current = {
        rangeEnd: state.rangeEnd,
        rangeStart: state.rangeStart,
      };
      setQueryStatus("loading");
    }, [
      loadedRange.rangeEnd,
      loadedRange.rangeStart,
      state.rangeEnd,
      state.rangeStart,
    ]);

    controls.failPending = () => {
      const pending = pendingRef.current;
      if (!pending) return;
      pendingRef.current = null;
      setFailedRange(pending);
      setQueryStatus("error");
      setLoadedRange((current) => current);
    };

    const items = useMemo(
      () => [
        makeItem("oct", "October Event", "2026-10-15"),
        makeItem("mar", "March Event", "2027-03-10"),
      ],
      [],
    );
    const entriesByDay = useMemo(
      () =>
        buildCalendarDayEntries({
          calendarColorByLocalId: new Map([[SAMPLE_SOURCE.localId, "blue"]]),
          items,
          rangeEnd: loadedRange.rangeEnd,
          rangeStart: loadedRange.rangeStart,
        }),
      [items, loadedRange.rangeEnd, loadedRange.rangeStart],
    );
    const sourcesByLocalId = useMemo(
      () => new Map([[SAMPLE_SOURCE.localId, SAMPLE_SOURCE]]),
      [],
    );
    const infinite = useMemo(
      () => ({
        dispatchAgenda,
        loadedRange,
        queryFailedRange: queryStatus === "error" ? failedRange : null,
        queryStatus,
        state,
      }),
      [failedRange, loadedRange, queryStatus, state],
    );

    return (
      <CalendarAgendaView
        entriesByDay={entriesByDay}
        infinite={infinite}
        onDateContextMenu={() => undefined}
        onOpenEntry={() => undefined}
        rangeEnd={loadedRange.rangeEnd}
        rangeStart={loadedRange.rangeStart}
        sourcesByLocalId={sourcesByLocalId}
        todayIso="2026-12-01"
      />
    );
  }

  try {
    const view = render(<FailureHarness />);
    const frame = view.getByRole("region", { name: "Agenda" });

    // Days: [2026-10-15 (72), 2026-12-01 (168), 2027-03-10 (264)].
    await waitFor(() => expect(frame.scrollTop).toBe(168));

    // Scroll down to trigger forward extension, then fail that query.
    frame.scrollTop = 260;
    fireEvent.scroll(frame);
    act(() => controls.failPending?.());

    // Now click Today (navigate to 2026-12-01): scrollTop must snap back to 168!
    act(() =>
      controls.dispatch?.({ targetDate: "2026-12-01", type: "navigate" }),
    );
    await waitFor(() => expect(frame.scrollTop).toBe(168));

    // Wheel-up while clamped at scrollTop = 0 extends backward even without a scroll event.
    frame.scrollTop = 0;
    fireEvent.wheel(frame, { deltaY: -40 });
    await waitFor(() => expect(controls.rangeStart).toBe("2026-06-04"));
  } finally {
    restoreLayout();
  }
});

test("mounting hidden (0px layout) and later measuring layout pins Today to its measured offsetTop", async () => {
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
      return this.classList.contains("calendar-agenda-days") ? 176 : 0;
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
        ? 620
        : 0;
    },
  });

  function HiddenMountHarness() {
    const [state, dispatchAgenda] = useReducer(
      transitionCalendarAgendaState,
      "2026-12-01",
      createInitialCalendarAgendaState,
    );
    const loadedRange = useMemo(
      () => ({ rangeEnd: state.rangeEnd, rangeStart: state.rangeStart }),
      [state.rangeEnd, state.rangeStart],
    );
    const entriesByDay = useMemo(
      () =>
        buildCalendarDayEntries({
          calendarColorByLocalId: new Map([[SAMPLE_SOURCE.localId, "blue"]]),
          items: [makeItem("nov", "November Event", "2026-11-15")],
          rangeEnd: loadedRange.rangeEnd,
          rangeStart: loadedRange.rangeStart,
        }),
      [loadedRange.rangeEnd, loadedRange.rangeStart],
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
        queryStatus: "ready" as const,
        state,
      }),
      [loadedRange, state],
    );
    return (
      <CalendarAgendaView
        entriesByDay={entriesByDay}
        infinite={infinite}
        onDateContextMenu={() => undefined}
        onOpenEntry={() => undefined}
        rangeEnd={loadedRange.rangeEnd}
        rangeStart={loadedRange.rangeStart}
        sourcesByLocalId={sourcesByLocalId}
        todayIso="2026-12-01"
      />
    );
  }

  try {
    const view = render(<HiddenMountHarness />);
    const frame = view.getByRole("region", { name: "Agenda" });
    await waitFor(() => expect(frame.scrollTop).toBe(72));

    // Pane becomes visible -> ResizeObserver fires and Today (offsetTop 168) pins to top!
    layoutVisible = true;
    act(() => {
      resizeCallback?.(
        [{ target: frame } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    });
    await waitFor(() => expect(frame.scrollTop).toBe(168));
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
