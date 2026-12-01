import {
  addDaysIso,
  addMonthsAnchoredIso,
  diffDaysIso,
  startOfMonthIso,
} from "../../../document-types/calendar/calendarRecurrence";
import type { CalendarViewMode } from "./calendarPreferences";

const AGENDA_PAST_BUFFER_DAYS = 90;
const AGENDA_FUTURE_BUFFER_DAYS = 120;
const AGENDA_COMFORT_MARGIN_DAYS = 30;
const AGENDA_CHUNK_DAYS = 90;
export const AGENDA_MAX_WINDOW_DAYS = 366;
export const AGENDA_MAX_EMPTY_AUTO_STEPS = 3;

const MIN_CALENDAR_ISO_DATE = "0001-01-01";
const MAX_CALENDAR_ISO_DATE = "9999-12-31";

export interface CalendarDateRange {
  readonly rangeEnd: string;
  readonly rangeStart: string;
}

export type CalendarAgendaDirection = "backward" | "forward";

export type CalendarAgendaState =
  | {
      readonly anchorDate: string;
      readonly jumpId: number;
      readonly rangeEnd: string;
      readonly rangeStart: string;
      readonly status: "jumping";
      readonly targetDate: string;
    }
  | {
      readonly anchorDate: string;
      readonly jumpId: number;
      readonly rangeEnd: string;
      readonly rangeStart: string;
      readonly status: "browsing";
    }
  | {
      readonly anchorDate: string;
      readonly autoStepCount: number;
      readonly direction: CalendarAgendaDirection;
      readonly jumpId: number;
      readonly previousFirstDay: string | null;
      readonly previousLastDay: string | null;
      readonly rangeEnd: string;
      readonly rangeStart: string;
      readonly status: "extending";
    };

export type CalendarAgendaEvent =
  | { readonly type: "enter-agenda" }
  | {
      readonly firstRenderedDay: string | null;
      readonly lastRenderedDay: string | null;
      readonly rangeEnd: string;
      readonly rangeStart: string;
      readonly stillAtEdge: boolean;
      readonly type: "extension-settled";
    }
  | { readonly jumpId: number; readonly type: "jump-settled" }
  | { readonly targetDate: string; readonly type: "navigate" }
  | {
      readonly fallbackRange: CalendarDateRange | null;
      readonly rangeEnd: string;
      readonly rangeStart: string;
      readonly type: "query-failed";
    }
  | {
      readonly direction: CalendarAgendaDirection;
      readonly firstRenderedDay: string | null;
      readonly lastRenderedDay: string | null;
      readonly type: "reach-edge";
    }
  | {
      readonly delta: -1 | 1;
      readonly type: "step";
      readonly view: CalendarViewMode;
    }
  | { readonly dateIso: string; readonly type: "visible-day-changed" };

function clampIsoDate(dateIso: string): string {
  if (dateIso < MIN_CALENDAR_ISO_DATE) return MIN_CALENDAR_ISO_DATE;
  if (dateIso > MAX_CALENDAR_ISO_DATE) return MAX_CALENDAR_ISO_DATE;
  return dateIso;
}

function clampDateToRange(
  dateIso: string,
  rangeStart: string,
  rangeEnd: string,
): string {
  if (dateIso < rangeStart) return rangeStart;
  if (dateIso > rangeEnd) return rangeEnd;
  return dateIso;
}

function addDaysClampedIso(dateIso: string, days: number): string {
  if (days < 0 && dateIso <= MIN_CALENDAR_ISO_DATE) {
    return MIN_CALENDAR_ISO_DATE;
  }
  if (days > 0 && dateIso >= MAX_CALENDAR_ISO_DATE) {
    return MAX_CALENDAR_ISO_DATE;
  }
  const minDelta = diffDaysIso(dateIso, MIN_CALENDAR_ISO_DATE);
  if (days <= minDelta) return MIN_CALENDAR_ISO_DATE;
  const maxDelta = diffDaysIso(dateIso, MAX_CALENDAR_ISO_DATE);
  if (days >= maxDelta) return MAX_CALENDAR_ISO_DATE;
  return clampIsoDate(addDaysIso(dateIso, days));
}

export function stepCalendarAnchorDate(
  view: CalendarViewMode,
  anchorDate: string,
  delta: -1 | 1,
): string {
  switch (view) {
    case "month":
      return clampIsoDate(
        addMonthsAnchoredIso(startOfMonthIso(anchorDate), delta),
      );
    case "week":
      return addDaysClampedIso(anchorDate, delta * 7);
    case "day":
      return addDaysClampedIso(anchorDate, delta);
    case "agenda":
      return clampIsoDate(addMonthsAnchoredIso(anchorDate, delta));
  }
}

export function computeInitialAgendaRange(
  anchorDate: string,
): CalendarDateRange {
  const clamped = clampIsoDate(anchorDate);
  return {
    rangeEnd: addDaysClampedIso(clamped, AGENDA_FUTURE_BUFFER_DAYS),
    rangeStart: addDaysClampedIso(clamped, -AGENDA_PAST_BUFFER_DAYS),
  };
}

export function extendAgendaRange(params: {
  readonly direction: CalendarAgendaDirection;
  readonly rangeEnd: string;
  readonly rangeStart: string;
}): CalendarDateRange {
  const { direction, rangeEnd, rangeStart } = params;
  if (direction === "backward") {
    const nextStart = addDaysClampedIso(rangeStart, -AGENDA_CHUNK_DAYS);
    const nextEnd =
      diffDaysIso(nextStart, rangeEnd) > AGENDA_MAX_WINDOW_DAYS
        ? addDaysClampedIso(nextStart, AGENDA_MAX_WINDOW_DAYS)
        : rangeEnd;
    return { rangeEnd: nextEnd, rangeStart: nextStart };
  }

  const nextEnd = addDaysClampedIso(rangeEnd, AGENDA_CHUNK_DAYS);
  const nextStart =
    diffDaysIso(rangeStart, nextEnd) > AGENDA_MAX_WINDOW_DAYS
      ? addDaysClampedIso(nextEnd, -AGENDA_MAX_WINDOW_DAYS)
      : rangeStart;
  return { rangeEnd: nextEnd, rangeStart: nextStart };
}

export function resolveEffectiveRenderRange(params: {
  readonly agendaState: CalendarAgendaState;
  readonly loadedRange: CalendarDateRange | null;
  readonly requestedRange: CalendarDateRange;
  readonly view: CalendarViewMode;
}): CalendarDateRange {
  const { agendaState, loadedRange, requestedRange, view } = params;
  if (view !== "agenda" || loadedRange === null) {
    return requestedRange;
  }
  if (agendaState.status === "extending") {
    return loadedRange;
  }
  if (agendaState.status === "jumping") {
    const coversTarget =
      agendaState.targetDate >= loadedRange.rangeStart &&
      agendaState.targetDate <= loadedRange.rangeEnd;
    return coversTarget ? loadedRange : requestedRange;
  }
  return loadedRange;
}

export function canExtendAgendaBackward(state: CalendarAgendaState): boolean {
  return state.rangeStart > MIN_CALENDAR_ISO_DATE;
}

export function canExtendAgendaForward(state: CalendarAgendaState): boolean {
  return state.rangeEnd < MAX_CALENDAR_ISO_DATE;
}

export function resolveAgendaJumpDayIso(
  days: ReadonlyArray<{ readonly dateIso: string }>,
  targetDate: string,
): string | null {
  for (const day of days) {
    if (day.dateIso >= targetDate) {
      return day.dateIso;
    }
  }
  return days.at(-1)?.dateIso ?? null;
}

export function createInitialCalendarAgendaState(
  initialDate: string,
): CalendarAgendaState {
  const targetDate = clampIsoDate(initialDate);
  const range = computeInitialAgendaRange(targetDate);
  return {
    anchorDate: targetDate,
    jumpId: 1,
    rangeEnd: range.rangeEnd,
    rangeStart: range.rangeStart,
    status: "jumping",
    targetDate,
  };
}

function isWithinComfortWindow(
  targetDate: string,
  rangeStart: string,
  rangeEnd: string,
): boolean {
  const innerStart =
    rangeStart <= MIN_CALENDAR_ISO_DATE
      ? MIN_CALENDAR_ISO_DATE
      : addDaysClampedIso(rangeStart, AGENDA_COMFORT_MARGIN_DAYS);
  const innerEnd =
    rangeEnd >= MAX_CALENDAR_ISO_DATE
      ? MAX_CALENDAR_ISO_DATE
      : addDaysClampedIso(rangeEnd, -AGENDA_COMFORT_MARGIN_DAYS);
  return targetDate >= innerStart && targetDate <= innerEnd;
}

function startAgendaExtension(params: {
  readonly anchorDate: string;
  readonly autoStepCount: number;
  readonly direction: CalendarAgendaDirection;
  readonly firstRenderedDay: string | null;
  readonly jumpId: number;
  readonly lastRenderedDay: string | null;
  readonly rangeEnd: string;
  readonly rangeStart: string;
}): CalendarAgendaState | null {
  if (params.autoStepCount >= AGENDA_MAX_EMPTY_AUTO_STEPS) {
    return null;
  }
  if (
    params.direction === "backward" &&
    params.rangeStart <= MIN_CALENDAR_ISO_DATE
  ) {
    return null;
  }
  if (
    params.direction === "forward" &&
    params.rangeEnd >= MAX_CALENDAR_ISO_DATE
  ) {
    return null;
  }

  const nextRange = extendAgendaRange({
    direction: params.direction,
    rangeEnd: params.rangeEnd,
    rangeStart: params.rangeStart,
  });
  if (
    nextRange.rangeStart === params.rangeStart &&
    nextRange.rangeEnd === params.rangeEnd
  ) {
    return null;
  }

  return {
    anchorDate: clampDateToRange(
      params.anchorDate,
      nextRange.rangeStart,
      nextRange.rangeEnd,
    ),
    autoStepCount: params.autoStepCount,
    direction: params.direction,
    jumpId: params.jumpId,
    previousFirstDay: params.firstRenderedDay,
    previousLastDay: params.lastRenderedDay,
    rangeEnd: nextRange.rangeEnd,
    rangeStart: nextRange.rangeStart,
    status: "extending",
  };
}

function didExtensionFindNewDays(
  state: Extract<CalendarAgendaState, { readonly status: "extending" }>,
  firstRenderedDay: string | null,
  lastRenderedDay: string | null,
): boolean {
  if (state.direction === "backward") {
    return (
      firstRenderedDay !== null &&
      (state.previousFirstDay === null ||
        firstRenderedDay < state.previousFirstDay)
    );
  }
  return (
    lastRenderedDay !== null &&
    (state.previousLastDay === null || lastRenderedDay > state.previousLastDay)
  );
}

function settleExtension(
  state: Extract<CalendarAgendaState, { readonly status: "extending" }>,
  event: Extract<CalendarAgendaEvent, { readonly type: "extension-settled" }>,
): CalendarAgendaState {
  if (
    state.rangeStart !== event.rangeStart ||
    state.rangeEnd !== event.rangeEnd
  ) {
    return state;
  }

  const foundInDirection = didExtensionFindNewDays(
    state,
    event.firstRenderedDay,
    event.lastRenderedDay,
  );
  if (!foundInDirection && event.stillAtEdge) {
    const chained = startAgendaExtension({
      anchorDate: state.anchorDate,
      autoStepCount: state.autoStepCount + 1,
      direction: state.direction,
      firstRenderedDay: event.firstRenderedDay,
      jumpId: state.jumpId,
      lastRenderedDay: event.lastRenderedDay,
      rangeEnd: state.rangeEnd,
      rangeStart: state.rangeStart,
    });
    if (chained) {
      return chained;
    }
  }

  return {
    anchorDate: state.anchorDate,
    jumpId: state.jumpId,
    rangeEnd: state.rangeEnd,
    rangeStart: state.rangeStart,
    status: "browsing",
  };
}

function handleNavigateEvent(
  state: CalendarAgendaState,
  rawTargetDate: string,
): CalendarAgendaState {
  const targetDate = clampIsoDate(rawTargetDate);
  const range = isWithinComfortWindow(
    targetDate,
    state.rangeStart,
    state.rangeEnd,
  )
    ? { rangeEnd: state.rangeEnd, rangeStart: state.rangeStart }
    : computeInitialAgendaRange(targetDate);
  return {
    anchorDate: targetDate,
    jumpId: state.jumpId + 1,
    rangeEnd: range.rangeEnd,
    rangeStart: range.rangeStart,
    status: "jumping",
    targetDate,
  };
}

function handleJumpSettledEvent(
  state: CalendarAgendaState,
  jumpId: number,
): CalendarAgendaState {
  if (state.status !== "jumping" || state.jumpId !== jumpId) {
    return state;
  }
  return {
    anchorDate: state.anchorDate,
    jumpId: state.jumpId,
    rangeEnd: state.rangeEnd,
    rangeStart: state.rangeStart,
    status: "browsing",
  };
}

function handleQueryFailedEvent(
  state: CalendarAgendaState,
  event: Extract<CalendarAgendaEvent, { readonly type: "query-failed" }>,
): CalendarAgendaState {
  if (
    state.status === "browsing" ||
    state.rangeStart !== event.rangeStart ||
    state.rangeEnd !== event.rangeEnd
  ) {
    return state;
  }
  const restoredRange = event.fallbackRange ?? {
    rangeEnd: state.rangeEnd,
    rangeStart: state.rangeStart,
  };
  return {
    anchorDate: clampDateToRange(
      state.anchorDate,
      restoredRange.rangeStart,
      restoredRange.rangeEnd,
    ),
    jumpId: state.jumpId,
    rangeEnd: restoredRange.rangeEnd,
    rangeStart: restoredRange.rangeStart,
    status: "browsing",
  };
}

export function transitionCalendarAgendaState(
  state: CalendarAgendaState,
  event: CalendarAgendaEvent,
): CalendarAgendaState {
  switch (event.type) {
    case "enter-agenda":
      return handleNavigateEvent(state, state.anchorDate);
    case "navigate":
      return handleNavigateEvent(state, event.targetDate);
    case "step":
      return handleNavigateEvent(
        state,
        stepCalendarAnchorDate(event.view, state.anchorDate, event.delta),
      );
    case "jump-settled":
      return handleJumpSettledEvent(state, event.jumpId);
    case "visible-day-changed":
      if (state.status !== "browsing" || state.anchorDate === event.dateIso) {
        return state;
      }
      return { ...state, anchorDate: clampIsoDate(event.dateIso) };
    case "reach-edge":
      if (state.status !== "browsing") {
        return state;
      }
      return (
        startAgendaExtension({
          anchorDate: state.anchorDate,
          autoStepCount: 0,
          direction: event.direction,
          firstRenderedDay: event.firstRenderedDay,
          jumpId: state.jumpId,
          lastRenderedDay: event.lastRenderedDay,
          rangeEnd: state.rangeEnd,
          rangeStart: state.rangeStart,
        }) ?? state
      );
    case "extension-settled":
      return state.status === "extending"
        ? settleExtension(state, event)
        : state;
    case "query-failed":
      return handleQueryFailedEvent(state, event);
    default: {
      const unreachable: never = event;
      throw new Error(`Unknown calendar agenda event ${String(unreachable)}`);
    }
  }
}
