import {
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
  canExtendAgendaBackward,
  canExtendAgendaForward,
  resolveAgendaJumpDayIso,
} from "../model/calendarAgendaMachine";
import type { CalendarQueryState } from "../model/calendarQueryMachine";
import type {
  CalendarAgendaDayGroup,
  CalendarVisibleRange,
} from "../model/calendarViewModel";
import {
  AGENDA_RUNWAY_PX,
  type AgendaScrollRefs,
  type AgendaViewportAnchor,
  applyProgrammaticScrollTop,
  captureAgendaViewportAnchor,
  consumeProgrammaticScroll,
  findTopVisibleAgendaDay,
  hasMeasuredAgendaLayout,
  isNearScrollEdge,
} from "./calendarAgendaScrollDom";

export interface CalendarAgendaInfiniteBinding {
  readonly dispatchAgenda: (event: CalendarAgendaEvent) => void;
  readonly loadedRange: CalendarVisibleRange | null;
  readonly queryFailedRange: CalendarVisibleRange | null;
  readonly queryStatus: CalendarQueryState["status"];
  readonly state: CalendarAgendaState;
}

function rangeMatchesState(
  range: CalendarVisibleRange | null,
  state: CalendarAgendaState,
): boolean {
  return (
    range !== null &&
    range.rangeStart === state.rangeStart &&
    range.rangeEnd === state.rangeEnd
  );
}

function settleAgendaJump(params: {
  readonly agendaDays: ReadonlyArray<CalendarAgendaDayGroup>;
  readonly daysEl: HTMLElement;
  readonly dispatchAgenda: (event: CalendarAgendaEvent) => void;
  readonly frame: HTMLElement;
  readonly hasLayout: boolean;
  readonly refs: AgendaScrollRefs;
  readonly state: Extract<CalendarAgendaState, { readonly status: "jumping" }>;
  readonly topRunwayPx: number;
  readonly viewportHeight: number;
}): void {
  const {
    agendaDays,
    daysEl,
    dispatchAgenda,
    frame,
    hasLayout,
    refs,
    state,
    topRunwayPx,
    viewportHeight,
  } = params;
  if (frame.clientHeight > 0 && viewportHeight === 0) {
    return;
  }
  const jumpDayIso = resolveAgendaJumpDayIso(agendaDays, state.targetDate);
  const section = jumpDayIso
    ? daysEl.querySelector<HTMLElement>(`[data-agenda-day="${jumpDayIso}"]`)
    : null;
  const targetScrollTop =
    section && hasLayout ? section.offsetTop : topRunwayPx;
  applyProgrammaticScrollTop(frame, targetScrollTop, refs);
  refs.anchorSnapshotRef.current = captureAgendaViewportAnchor(frame, daysEl);
  dispatchAgenda({ jumpId: state.jumpId, type: "jump-settled" });
}

function restoreAnchorAfterExtension(params: {
  readonly daysEl: HTMLElement;
  readonly firstRenderedDay: string | null;
  readonly frame: HTMLElement;
  readonly hasLayout: boolean;
  readonly refs: AgendaScrollRefs;
  readonly state: Extract<
    CalendarAgendaState,
    { readonly status: "extending" }
  >;
  readonly topRunwayPx: number;
}): void {
  const {
    daysEl,
    firstRenderedDay,
    frame,
    hasLayout,
    refs,
    state,
    topRunwayPx,
  } = params;
  if (hasLayout) {
    const anchor = refs.anchorSnapshotRef.current;
    const section = anchor
      ? daysEl.querySelector<HTMLElement>(
          `[data-agenda-day="${anchor.dateIso}"]`,
        )
      : null;
    if (section && anchor) {
      applyProgrammaticScrollTop(
        frame,
        section.offsetTop - anchor.viewportOffset,
        refs,
      );
    }
    refs.anchorSnapshotRef.current = captureAgendaViewportAnchor(frame, daysEl);
    return;
  }
  const foundEarlier =
    state.direction === "backward" &&
    firstRenderedDay !== null &&
    (state.previousFirstDay === null ||
      firstRenderedDay < state.previousFirstDay);
  if (foundEarlier) {
    applyProgrammaticScrollTop(frame, topRunwayPx, refs);
  }
}

function settleAgendaExtension(params: {
  readonly agendaDays: ReadonlyArray<CalendarAgendaDayGroup>;
  readonly daysEl: HTMLElement;
  readonly dispatchAgenda: (event: CalendarAgendaEvent) => void;
  readonly frame: HTMLElement;
  readonly hasLayout: boolean;
  readonly refs: AgendaScrollRefs;
  readonly state: Extract<
    CalendarAgendaState,
    { readonly status: "extending" }
  >;
  readonly topRunwayPx: number;
}): void {
  const {
    agendaDays,
    daysEl,
    dispatchAgenda,
    frame,
    hasLayout,
    state,
    topRunwayPx,
  } = params;
  const firstRenderedDay = agendaDays[0]?.dateIso ?? null;
  const lastRenderedDay = agendaDays.at(-1)?.dateIso ?? null;
  restoreAnchorAfterExtension({ ...params, firstRenderedDay });
  const stillAtEdge = isNearScrollEdge({
    daysEl,
    direction: state.direction,
    frame,
    hasLayout,
    scrollTop: frame.scrollTop,
    topRunwayPx,
  });
  dispatchAgenda({
    firstRenderedDay,
    lastRenderedDay,
    rangeEnd: state.rangeEnd,
    rangeStart: state.rangeStart,
    stillAtEdge,
    type: "extension-settled",
  });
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
  if (!infinite) {
    return;
  }
  const { dispatchAgenda, loadedRange, queryFailedRange, queryStatus, state } =
    infinite;
  if (
    queryStatus === "error" &&
    state.status !== "browsing" &&
    rangeMatchesState(queryFailedRange, state)
  ) {
    dispatchAgenda({
      rangeEnd: state.rangeEnd,
      rangeStart: state.rangeStart,
      type: "query-failed",
    });
    return;
  }
  if (
    queryStatus !== "ready" ||
    !rangeMatchesState(loadedRange, state) ||
    !frame ||
    !daysEl
  ) {
    return;
  }
  const hasLayout = hasMeasuredAgendaLayout(frame, daysEl);
  if (state.status === "jumping") {
    settleAgendaJump({
      agendaDays,
      daysEl,
      dispatchAgenda,
      frame,
      hasLayout,
      refs,
      state,
      topRunwayPx,
      viewportHeight,
    });
    return;
  }
  if (state.status === "extending") {
    settleAgendaExtension({
      agendaDays,
      daysEl,
      dispatchAgenda,
      frame,
      hasLayout,
      refs,
      state,
      topRunwayPx,
    });
  }
}

function dispatchScrollDirectionEvents(params: {
  readonly agendaDays: ReadonlyArray<CalendarAgendaDayGroup>;
  readonly currentScrollTop: number;
  readonly daysEl: HTMLElement | null;
  readonly delta: number;
  readonly dispatchAgenda: (event: CalendarAgendaEvent) => void;
  readonly frame: HTMLElement;
  readonly state: Extract<CalendarAgendaState, { readonly status: "browsing" }>;
  readonly topRunwayPx: number;
}): void {
  const {
    agendaDays,
    currentScrollTop,
    daysEl,
    delta,
    dispatchAgenda,
    frame,
    state,
    topRunwayPx,
  } = params;
  const direction: CalendarAgendaDirection = delta < 0 ? "backward" : "forward";
  const oppositeDirection: CalendarAgendaDirection =
    direction === "backward" ? "forward" : "backward";
  const oppositeSteps =
    oppositeDirection === "backward"
      ? state.emptyBackwardSteps
      : state.emptyForwardSteps;
  if (oppositeSteps > 0) {
    dispatchAgenda({
      direction: oppositeDirection,
      type: "clear-empty-steps",
    });
  }
  if (!daysEl) {
    return;
  }
  const hasLayout = hasMeasuredAgendaLayout(frame, daysEl);
  if (
    isNearScrollEdge({
      daysEl,
      direction,
      frame,
      hasLayout,
      scrollTop: currentScrollTop,
      topRunwayPx,
    })
  ) {
    dispatchAgenda({
      direction,
      firstRenderedDay: agendaDays[0]?.dateIso ?? null,
      lastRenderedDay: agendaDays.at(-1)?.dateIso ?? null,
      type: "reach-edge",
    });
  }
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
  if (daysEl) {
    refs.anchorSnapshotRef.current = captureAgendaViewportAnchor(frame, daysEl);
  }
  if (delta === 0 || infinite.state.status !== "browsing") {
    return;
  }
  if (daysEl) {
    const visibleDay = findTopVisibleAgendaDay(daysEl, currentScrollTop);
    if (visibleDay && visibleDay !== infinite.state.anchorDate) {
      infinite.dispatchAgenda({
        dateIso: visibleDay,
        type: "visible-day-changed",
      });
    }
  }
  dispatchScrollDirectionEvents({
    agendaDays,
    currentScrollTop,
    daysEl,
    delta,
    dispatchAgenda: infinite.dispatchAgenda,
    frame,
    state: infinite.state,
    topRunwayPx,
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

  const topRunwayPx =
    infinite && canExtendAgendaBackward(infinite.state) ? AGENDA_RUNWAY_PX : 0;
  const bottomRunwayPx = infinite
    ? canExtendAgendaForward(infinite.state)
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

  return {
    bottomRunwayPx,
    daysRef,
    frameRef,
    onScroll: infinite ? handleScroll : undefined,
    topRunwayPx,
  };
}
