import {
  type WheelEvent as ReactWheelEvent,
  type RefCallback,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { useMiniAppFrameBox } from "../../../components/mini-app/virtual/MiniAppVirtual";
import {
  type CalendarAgendaDirection,
  type CalendarAgendaEvent,
  type CalendarAgendaState,
  resolveAgendaJumpDayIso,
} from "../model/calendarAgendaMachine";
import {
  type CalendarAgendaDayGroup,
  pickShiftedWindowCenterDate,
} from "../model/calendarAgendaModel";
import {
  AGENDA_RUNWAY_PX,
  type AgendaScrollRefs,
  type AgendaViewportAnchor,
  applyProgrammaticScrollTop,
  consumeProgrammaticScroll,
  hasMeasuredAgendaLayout,
  isNearScrollEdge,
  measureAgendaScrollPosition,
} from "./calendarAgendaScrollDom";

export interface CalendarAgendaInfiniteBinding {
  readonly days: ReadonlyArray<CalendarAgendaDayGroup>;
  readonly dispatchAgenda: (event: CalendarAgendaEvent) => void;
  readonly hasEarlierDays: boolean;
  readonly hasLaterDays: boolean;
  readonly isAllEventsLoaded: boolean;
  readonly state: CalendarAgendaState;
}

function pinAgendaTargetDay(params: {
  readonly agendaDays: ReadonlyArray<CalendarAgendaDayGroup>;
  readonly daysEl: HTMLElement;
  readonly frame: HTMLElement;
  readonly hasLayout: boolean;
  readonly refs: AgendaScrollRefs;
  readonly targetDate: string;
  readonly topRunwayPx: number;
}): void {
  const {
    agendaDays,
    daysEl,
    frame,
    hasLayout,
    refs,
    targetDate,
    topRunwayPx,
  } = params;
  const jumpDayIso = resolveAgendaJumpDayIso(agendaDays, targetDate);
  const section = jumpDayIso
    ? daysEl.querySelector<HTMLElement>(`[data-agenda-day="${jumpDayIso}"]`)
    : null;
  const targetScrollTop =
    section && hasLayout ? section.offsetTop : topRunwayPx;
  applyProgrammaticScrollTop(frame, targetScrollTop, refs);
  refs.anchorSnapshotRef.current = measureAgendaScrollPosition(
    frame,
    daysEl,
  ).anchor;
}

function restoreMeasuredAnchor(
  frame: HTMLElement,
  daysEl: HTMLElement,
  refs: AgendaScrollRefs,
): void {
  const anchor = refs.anchorSnapshotRef.current;
  const section = anchor
    ? daysEl.querySelector<HTMLElement>(`[data-agenda-day="${anchor.dateIso}"]`)
    : null;
  if (section && anchor) {
    const desired = Math.max(
      0,
      Math.round(section.offsetTop - anchor.viewportOffset),
    );
    if (desired !== frame.scrollTop) {
      applyProgrammaticScrollTop(frame, desired, refs);
    }
  }
  refs.anchorSnapshotRef.current = measureAgendaScrollPosition(
    frame,
    daysEl,
  ).anchor;
}

function hasMoreInDirection(
  infinite: CalendarAgendaInfiniteBinding,
  direction: CalendarAgendaDirection,
): boolean {
  return direction === "backward"
    ? infinite.hasEarlierDays
    : infinite.hasLaterDays;
}

function reconcileAgendaLayoutEffect(params: {
  readonly agendaDays: ReadonlyArray<CalendarAgendaDayGroup>;
  readonly daysEl: HTMLElement | null;
  readonly frame: HTMLElement | null;
  readonly infinite: CalendarAgendaInfiniteBinding | undefined;
  readonly refs: AgendaScrollRefs;
  readonly topRunwayPx: number;
  readonly viewportHeight: number;
}): void {
  const {
    agendaDays,
    daysEl,
    frame,
    infinite,
    refs,
    topRunwayPx,
    viewportHeight,
  } = params;
  if (!infinite?.isAllEventsLoaded || !frame || !daysEl) {
    return;
  }
  const { dispatchAgenda, state } = infinite;
  const hasLayout = hasMeasuredAgendaLayout(frame, daysEl);

  if (state.status === "jumping" || state.status === "awaiting-data") {
    if (frame.clientHeight > 0 && viewportHeight === 0) {
      return;
    }
    pinAgendaTargetDay({
      agendaDays,
      daysEl,
      frame,
      hasLayout,
      refs,
      targetDate: state.targetDate,
      topRunwayPx,
    });
    dispatchAgenda({
      hasLayout,
      jumpId: state.jumpId,
      type: "jump-settled",
    });
    return;
  }

  if (state.status === "awaiting-layout") {
    if (!hasLayout || (frame.clientHeight > 0 && viewportHeight === 0)) {
      return;
    }
    pinAgendaTargetDay({
      agendaDays,
      daysEl,
      frame,
      hasLayout: true,
      refs,
      targetDate: state.targetDate,
      topRunwayPx,
    });
    dispatchAgenda({ jumpId: state.jumpId, type: "layout-measured" });
    return;
  }

  if (hasLayout) {
    restoreMeasuredAnchor(frame, daysEl, refs);
  }
}

function maybeShiftActiveWindow(params: {
  readonly agendaDays: ReadonlyArray<CalendarAgendaDayGroup>;
  readonly currentScrollTop: number;
  readonly daysEl: HTMLElement;
  readonly direction: CalendarAgendaDirection;
  readonly frame: HTMLElement;
  readonly infinite: CalendarAgendaInfiniteBinding;
  readonly topRunwayPx: number;
}): void {
  const {
    agendaDays,
    currentScrollTop,
    daysEl,
    direction,
    frame,
    infinite,
    topRunwayPx,
  } = params;
  if (
    !hasMoreInDirection(infinite, direction) ||
    !isNearScrollEdge({
      daysEl,
      direction,
      frame,
      hasLayout: hasMeasuredAgendaLayout(frame, daysEl),
      scrollTop: currentScrollTop,
      topRunwayPx,
    })
  ) {
    return;
  }
  infinite.dispatchAgenda({
    nextCenterDate: pickShiftedWindowCenterDate(
      agendaDays,
      direction,
      infinite.state.windowCenterDate,
    ),
    type: "shift-window",
  });
}

function processAgendaUserScroll(params: {
  readonly agendaDays: ReadonlyArray<CalendarAgendaDayGroup>;
  readonly daysEl: HTMLElement | null;
  readonly frame: HTMLElement | null;
  readonly infinite: CalendarAgendaInfiniteBinding | undefined;
  readonly refs: AgendaScrollRefs;
  readonly topRunwayPx: number;
}): void {
  const { agendaDays, daysEl, frame, infinite, refs, topRunwayPx } = params;
  if (!infinite || !frame) {
    return;
  }
  const currentScrollTop = frame.scrollTop;
  if (consumeProgrammaticScroll(currentScrollTop, refs)) {
    return;
  }
  const delta = currentScrollTop - refs.lastScrollTopRef.current;
  refs.lastScrollTopRef.current = currentScrollTop;
  const measured = daysEl
    ? measureAgendaScrollPosition(frame, daysEl)
    : { anchor: null, topVisibleDay: null };
  if (daysEl) {
    refs.anchorSnapshotRef.current = measured.anchor;
  }
  if (delta === 0 || infinite.state.status === "jumping") {
    return;
  }
  if (
    infinite.state.status === "awaiting-layout" ||
    infinite.state.status === "awaiting-data"
  ) {
    infinite.dispatchAgenda({ type: "user-scrolled" });
  }
  if (
    measured.topVisibleDay &&
    measured.topVisibleDay !== infinite.state.anchorDate
  ) {
    infinite.dispatchAgenda({
      dateIso: measured.topVisibleDay,
      type: "visible-day-changed",
    });
  }
  if (!daysEl) {
    return;
  }
  maybeShiftActiveWindow({
    agendaDays,
    currentScrollTop,
    daysEl,
    direction: delta < 0 ? "backward" : "forward",
    frame,
    infinite,
    topRunwayPx,
  });
}

function processBoundaryWheel(params: {
  readonly agendaDays: ReadonlyArray<CalendarAgendaDayGroup>;
  readonly deltaY: number;
  readonly frame: HTMLElement | null;
  readonly infinite: CalendarAgendaInfiniteBinding | undefined;
}): void {
  const { agendaDays, deltaY, frame, infinite } = params;
  if (
    !infinite ||
    !frame ||
    deltaY === 0 ||
    infinite.state.status !== "browsing"
  ) {
    return;
  }
  const atTop = deltaY < 0 && frame.scrollTop <= 0;
  const maxScrollTop = Math.max(0, frame.scrollHeight - frame.clientHeight);
  const atBottom = deltaY > 0 && frame.scrollTop >= maxScrollTop - 1;
  if (!atTop && !atBottom) {
    return;
  }
  const direction: CalendarAgendaDirection = atTop ? "backward" : "forward";
  if (!hasMoreInDirection(infinite, direction)) {
    return;
  }
  infinite.dispatchAgenda({
    nextCenterDate: pickShiftedWindowCenterDate(
      agendaDays,
      direction,
      infinite.state.windowCenterDate,
    ),
    type: "shift-window",
  });
}

export function useCalendarAgendaScroll(params: {
  readonly agendaDays: ReadonlyArray<CalendarAgendaDayGroup>;
  readonly infinite: CalendarAgendaInfiniteBinding | undefined;
}): {
  readonly bottomRunwayPx: number;
  readonly daysRef: RefObject<HTMLDivElement | null>;
  readonly frameRef: RefCallback<HTMLElement>;
  readonly onScroll: (() => void) | undefined;
  readonly onWheel: ((event: ReactWheelEvent<HTMLElement>) => void) | undefined;
  readonly topRunwayPx: number;
} {
  const { agendaDays, infinite } = params;
  const { frame, frameRef, viewportHeight } = useMiniAppFrameBox<HTMLElement>();
  const daysRef = useRef<HTMLDivElement | null>(null);
  const lastScrollTopRef = useRef(0);
  const programmaticScrollTopRef = useRef<number | null>(null);
  const anchorSnapshotRef = useRef<AgendaViewportAnchor | null>(null);
  const refs = useMemo<AgendaScrollRefs>(
    () => ({ anchorSnapshotRef, lastScrollTopRef, programmaticScrollTopRef }),
    [],
  );

  const topRunwayPx = infinite?.hasEarlierDays ? AGENDA_RUNWAY_PX : 0;
  const bottomRunwayPx = infinite
    ? infinite.hasLaterDays
      ? viewportHeight + AGENDA_RUNWAY_PX
      : Math.max(0, viewportHeight)
    : 0;

  useLayoutEffect(() => {
    reconcileAgendaLayoutEffect({
      agendaDays,
      daysEl: daysRef.current,
      frame,
      infinite,
      refs,
      topRunwayPx,
      viewportHeight,
    });
  }, [agendaDays, frame, infinite, refs, topRunwayPx, viewportHeight]);

  const handleScroll = useCallback(() => {
    processAgendaUserScroll({
      agendaDays,
      daysEl: daysRef.current,
      frame,
      infinite,
      refs,
      topRunwayPx,
    });
  }, [agendaDays, frame, infinite, refs, topRunwayPx]);

  const handleWheel = useCallback(
    (event: ReactWheelEvent<HTMLElement>) => {
      processBoundaryWheel({
        agendaDays,
        deltaY: event.deltaY,
        frame,
        infinite,
      });
    },
    [agendaDays, frame, infinite],
  );

  return {
    bottomRunwayPx,
    daysRef,
    frameRef,
    onScroll: infinite ? handleScroll : undefined,
    onWheel: infinite ? handleWheel : undefined,
    topRunwayPx,
  };
}
