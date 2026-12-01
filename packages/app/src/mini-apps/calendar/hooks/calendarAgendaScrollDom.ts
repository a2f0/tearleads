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

export function captureAgendaViewportAnchor(
  frame: HTMLElement,
  daysEl: HTMLElement,
): AgendaViewportAnchor | null {
  if (!hasMeasuredAgendaLayout(frame, daysEl)) {
    return null;
  }
  const scrollTop = frame.scrollTop;
  const sections = daysEl.querySelectorAll<HTMLElement>("[data-agenda-day]");
  let lastSection: HTMLElement | null = null;
  for (const section of sections) {
    lastSection = section;
    const dateIso = section.getAttribute("data-agenda-day");
    if (dateIso && section.offsetTop + section.offsetHeight > scrollTop) {
      return { dateIso, viewportOffset: section.offsetTop - scrollTop };
    }
  }
  const fallbackIso = lastSection?.getAttribute("data-agenda-day");
  if (!lastSection || !fallbackIso) {
    return null;
  }
  return {
    dateIso: fallbackIso,
    viewportOffset: lastSection.offsetTop - scrollTop,
  };
}

export function findTopVisibleAgendaDay(
  daysEl: HTMLElement,
  scrollTop: number,
): string | null {
  if (daysEl.offsetHeight <= 0) {
    return null;
  }
  const sections = daysEl.querySelectorAll<HTMLElement>("[data-agenda-day]");
  let lastIso: string | null = null;
  for (const section of sections) {
    const dateIso = section.getAttribute("data-agenda-day");
    if (!dateIso) continue;
    lastIso = dateIso;
    if (
      section.offsetTop + section.offsetHeight >
      scrollTop + TOP_VISIBLE_DAY_SLOP_PX
    ) {
      return dateIso;
    }
  }
  return lastIso;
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
