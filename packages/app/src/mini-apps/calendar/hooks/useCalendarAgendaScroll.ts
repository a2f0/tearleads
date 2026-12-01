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
  consumeProgrammaticScroll,
  hasMeasuredAgendaLayout,
  isNearScrollEdge,
  measureAgendaScrollPosition,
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
  pinAgendaTargetDay({
    agendaDays,
    daysEl,
    frame,
    hasLayout,
    refs,
    targetDate: state.targetDate,
    topRunwayPx,
  });
  refs.pendingLayoutJumpTargetRef.current = hasLayout ? null : state.targetDate;
  dispatchAgenda({ jumpId: state.jumpId, type: "jump-settled" });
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
    refs,
    state,
    topRunwayPx,
  } = params;
  const firstRenderedDay = agendaDays[0]?.dateIso ?? null;
  const lastRenderedDay = agendaDays.at(-1)?.dateIso ?? null;

  if (hasLayout) {
    restoreMeasuredAnchor(frame, daysEl, refs);
  } else {
    const foundEarlier =
      state.direction === "backward" &&
      firstRenderedDay !== null &&
      (state.previousFirstDay === null ||
        firstRenderedDay < state.previousFirstDay);
    if (foundEarlier) {
      applyProgrammaticScrollTop(frame, topRunwayPx, refs);
    }
  }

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

function reconcileBrowsingLayout(params: {
  readonly agendaDays: ReadonlyArray<CalendarAgendaDayGroup>;
  readonly daysEl: HTMLElement;
  readonly frame: HTMLElement;
  readonly hasLayout: boolean;
  readonly refs: AgendaScrollRefs;
  readonly topRunwayPx: number;
}): void {
  const { agendaDays, daysEl, frame, hasLayout, refs, topRunwayPx } = params;
  if (!hasLayout) {
    return;
  }
  const deferredTarget = refs.pendingLayoutJumpTargetRef.current;
  if (deferredTarget !== null) {
    refs.pendingLayoutJumpTargetRef.current = null;
    pinAgendaTargetDay({
      agendaDays,
      daysEl,
      frame,
      hasLayout: true,
      refs,
      targetDate: deferredTarget,
      topRunwayPx,
    });
    return;
  }
  restoreMeasuredAnchor(frame, daysEl, refs);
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
  const loadedMatches = rangeMatchesState(loadedRange, state);

  // Settle an in-range jump against already-loaded data even if an earlier
  // out-of-range extension failed.
  if (state.status === "jumping" && loadedMatches && frame && daysEl) {
    settleAgendaJump({
      agendaDays,
      daysEl,
      dispatchAgenda,
      frame,
      hasLayout: hasMeasuredAgendaLayout(frame, daysEl),
      refs,
      state,
      topRunwayPx,
      viewportHeight,
    });
    return;
  }

  if (
    queryStatus === "error" &&
    state.status !== "browsing" &&
    rangeMatchesState(queryFailedRange, state)
  ) {
    dispatchAgenda({
      fallbackRange: loadedRange,
      rangeEnd: state.rangeEnd,
      rangeStart: state.rangeStart,
      type: "query-failed",
    });
    return;
  }
  if (queryStatus !== "ready" || !loadedMatches || !frame || !daysEl) {
    return;
  }
  const hasLayout = hasMeasuredAgendaLayout(frame, daysEl);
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
    return;
  }
  if (state.status === "browsing") {
    reconcileBrowsingLayout({
      agendaDays,
      daysEl,
      frame,
      hasLayout,
      refs,
      topRunwayPx,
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
  refs.pendingLayoutJumpTargetRef.current = null;
  const measured = daysEl
    ? measureAgendaScrollPosition(frame, daysEl)
    : { anchor: null, topVisibleDay: null };
  if (daysEl) {
    refs.anchorSnapshotRef.current = measured.anchor;
  }
  if (delta === 0 || infinite.state.status !== "browsing") {
    return;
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
  const direction: CalendarAgendaDirection = delta < 0 ? "backward" : "forward";
  if (
    isNearScrollEdge({
      daysEl,
      direction,
      frame,
      hasLayout: hasMeasuredAgendaLayout(frame, daysEl),
      scrollTop: currentScrollTop,
      topRunwayPx,
    })
  ) {
    infinite.dispatchAgenda({
      direction,
      firstRenderedDay: agendaDays[0]?.dateIso ?? null,
      lastRenderedDay: agendaDays.at(-1)?.dateIso ?? null,
      type: "reach-edge",
    });
  }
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
  infinite.dispatchAgenda({
    direction: atTop ? "backward" : "forward",
    firstRenderedDay: agendaDays[0]?.dateIso ?? null,
    lastRenderedDay: agendaDays.at(-1)?.dateIso ?? null,
    type: "reach-edge",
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
  const pendingLayoutJumpTargetRef = useRef<string | null>(null);
  const programmaticScrollTopRef = useRef<number | null>(null);
  const anchorSnapshotRef = useRef<AgendaViewportAnchor | null>(null);
  const refs = useMemo<AgendaScrollRefs>(
    () => ({
      anchorSnapshotRef,
      lastScrollTopRef,
      pendingLayoutJumpTargetRef,
      programmaticScrollTopRef,
    }),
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
