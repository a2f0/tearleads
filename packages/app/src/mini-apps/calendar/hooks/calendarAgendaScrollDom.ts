import type { MutableRefObject } from "react";
import type { CalendarAgendaDirection } from "../model/calendarAgendaMachine";

export const AGENDA_RUNWAY_PX = 72;
const AGENDA_RUNWAY_EDGE_PX = 48;
const AGENDA_PREFETCH_PX = 160;
const TOP_VISIBLE_DAY_SLOP_PX = 4;

export interface AgendaViewportAnchor {
  readonly dateIso: string;
  readonly viewportOffset: number;
}

export interface AgendaScrollRefs {
  readonly anchorSnapshotRef: MutableRefObject<AgendaViewportAnchor | null>;
  readonly lastScrollTopRef: MutableRefObject<number>;
  readonly pendingLayoutJumpTargetRef: MutableRefObject<string | null>;
  readonly programmaticScrollTopRef: MutableRefObject<number | null>;
}

export function hasMeasuredAgendaLayout(
  frame: HTMLElement | null,
  daysEl: HTMLElement | null,
): boolean {
  return Boolean(
    frame && daysEl && (daysEl.offsetHeight > 0 || frame.scrollHeight > 0),
  );
}

export function applyProgrammaticScrollTop(
  frame: HTMLElement,
  nextScrollTop: number,
  refs: AgendaScrollRefs,
): void {
  const target = Math.max(0, Math.round(nextScrollTop));
  frame.scrollTop = target;
  const applied = frame.scrollTop;
  refs.lastScrollTopRef.current = applied;
  refs.programmaticScrollTopRef.current = applied;
}

export function consumeProgrammaticScroll(
  currentScrollTop: number,
  refs: AgendaScrollRefs,
): boolean {
  if (
    refs.programmaticScrollTopRef.current !== null &&
    Math.abs(currentScrollTop - refs.programmaticScrollTopRef.current) <= 1
  ) {
    refs.programmaticScrollTopRef.current = null;
    refs.lastScrollTopRef.current = currentScrollTop;
    return true;
  }
  refs.programmaticScrollTopRef.current = null;
  return false;
}

function finalizeScannedSections(params: {
  readonly anchor: AgendaViewportAnchor | null;
  readonly checkVisible: boolean;
  readonly lastIso: string | null;
  readonly lastSection: HTMLElement | null;
  readonly scrollTop: number;
  readonly topVisibleDay: string | null;
}): {
  readonly anchor: AgendaViewportAnchor | null;
  readonly topVisibleDay: string | null;
} {
  const {
    anchor,
    checkVisible,
    lastIso,
    lastSection,
    scrollTop,
    topVisibleDay,
  } = params;
  const fallbackAnchor =
    lastSection && lastIso
      ? { dateIso: lastIso, viewportOffset: lastSection.offsetTop - scrollTop }
      : null;
  return {
    anchor: anchor ?? fallbackAnchor,
    topVisibleDay: checkVisible ? (topVisibleDay ?? lastIso) : null,
  };
}

function scanAgendaDaySections(
  daysEl: HTMLElement,
  scrollTop: number,
  checkVisible: boolean,
): {
  readonly anchor: AgendaViewportAnchor | null;
  readonly topVisibleDay: string | null;
} {
  let anchor: AgendaViewportAnchor | null = null;
  let topVisibleDay: string | null = null;
  let lastSection: HTMLElement | null = null;
  let lastIso: string | null = null;

  for (const section of daysEl.querySelectorAll<HTMLElement>(
    "[data-agenda-day]",
  )) {
    const dateIso = section.getAttribute("data-agenda-day");
    if (!dateIso) continue;
    lastSection = section;
    lastIso = dateIso;
    const bottom = section.offsetTop + section.offsetHeight;
    if (anchor === null && bottom > scrollTop) {
      anchor = { dateIso, viewportOffset: section.offsetTop - scrollTop };
    }
    if (
      topVisibleDay === null &&
      bottom > scrollTop + TOP_VISIBLE_DAY_SLOP_PX
    ) {
      topVisibleDay = dateIso;
    }
    if (anchor !== null && topVisibleDay !== null) {
      break;
    }
  }

  return finalizeScannedSections({
    anchor,
    checkVisible,
    lastIso,
    lastSection,
    scrollTop,
    topVisibleDay,
  });
}

export function measureAgendaScrollPosition(
  frame: HTMLElement,
  daysEl: HTMLElement,
): {
  readonly anchor: AgendaViewportAnchor | null;
  readonly topVisibleDay: string | null;
} {
  if (!hasMeasuredAgendaLayout(frame, daysEl)) {
    return { anchor: null, topVisibleDay: null };
  }
  return scanAgendaDaySections(
    daysEl,
    frame.scrollTop,
    daysEl.offsetHeight > 0,
  );
}

export function isNearScrollEdge(params: {
  readonly daysEl: HTMLElement;
  readonly direction: CalendarAgendaDirection;
  readonly frame: HTMLElement;
  readonly hasLayout: boolean;
  readonly scrollTop: number;
  readonly topRunwayPx: number;
}): boolean {
  const { daysEl, direction, frame, hasLayout, scrollTop, topRunwayPx } =
    params;
  if (!hasLayout) {
    return direction === "backward"
      ? scrollTop <= AGENDA_RUNWAY_EDGE_PX
      : scrollTop >= topRunwayPx + AGENDA_RUNWAY_EDGE_PX;
  }
  if (direction === "backward") {
    return scrollTop - daysEl.offsetTop <= AGENDA_PREFETCH_PX;
  }
  return (
    daysEl.offsetTop + daysEl.offsetHeight - (scrollTop + frame.clientHeight) <=
    AGENDA_PREFETCH_PX
  );
}
