import {
  addDaysIso,
  diffDaysIso,
} from "../../../document-types/calendar/calendarRecurrence";

const AGENDA_PAST_BUFFER_DAYS = 90;
const AGENDA_FUTURE_BUFFER_DAYS = 120;
const AGENDA_COMFORT_MARGIN_DAYS = 30;
const AGENDA_CHUNK_DAYS = 90;
export const AGENDA_MAX_WINDOW_DAYS = 366;
export const AGENDA_MAX_EMPTY_AUTO_STEPS = 3;

const MIN_CALENDAR_ISO_DATE = "0001-01-01";
const MAX_CALENDAR_ISO_DATE = "9999-12-31";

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
      readonly emptyBackwardSteps: number;
      readonly emptyForwardSteps: number;
      readonly jumpId: number;
      readonly rangeEnd: string;
      readonly rangeStart: string;
      readonly status: "browsing";
    }
  | {
      readonly anchorDate: string;
      readonly direction: CalendarAgendaDirection;
      readonly emptyBackwardSteps: number;
      readonly emptyForwardSteps: number;
      readonly jumpId: number;
      readonly previousFirstDay: string | null;
      readonly previousLastDay: string | null;
      readonly rangeEnd: string;
      readonly rangeStart: string;
      readonly status: "extending";
    };

export type CalendarAgendaEvent =
  | {
      readonly direction: CalendarAgendaDirection;
      readonly type: "clear-empty-steps";
    }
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
  | { readonly dateIso: string; readonly type: "visible-day-changed" };

function clampIsoDate(dateIso: string): string {
  if (dateIso < MIN_CALENDAR_ISO_DATE) return MIN_CALENDAR_ISO_DATE;
  if (dateIso > MAX_CALENDAR_ISO_DATE) return MAX_CALENDAR_ISO_DATE;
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

export function computeInitialAgendaRange(anchorDate: string): {
  readonly rangeEnd: string;
  readonly rangeStart: string;
} {
  const clamped = clampIsoDate(anchorDate);
  return {
    rangeEnd: addDaysClampedIso(clamped, AGENDA_FUTURE_BUFFER_DAYS),
    rangeStart: addDaysClampedIso(clamped, -AGENDA_PAST_BUFFER_DAYS),
  };
}

export function extendAgendaRange(params: {
  readonly direction: CalendarAgendaDirection;
  readonly preserveDate: string;
  readonly rangeEnd: string;
  readonly rangeStart: string;
}): {
  readonly rangeEnd: string;
  readonly rangeStart: string;
} {
  const { direction, preserveDate, rangeEnd, rangeStart } = params;
  if (direction === "backward") {
    const nextStart = addDaysClampedIso(rangeStart, -AGENDA_CHUNK_DAYS);
    if (diffDaysIso(nextStart, rangeEnd) <= AGENDA_MAX_WINDOW_DAYS) {
      return { rangeEnd, rangeStart: nextStart };
    }
    const trimmedEnd = addDaysClampedIso(nextStart, AGENDA_MAX_WINDOW_DAYS);
    return {
      rangeEnd: trimmedEnd < preserveDate ? preserveDate : trimmedEnd,
      rangeStart: nextStart,
    };
  }

  const nextEnd = addDaysClampedIso(rangeEnd, AGENDA_CHUNK_DAYS);
  if (diffDaysIso(rangeStart, nextEnd) <= AGENDA_MAX_WINDOW_DAYS) {
    return { rangeEnd: nextEnd, rangeStart };
  }
  const trimmedStart = addDaysClampedIso(nextEnd, -AGENDA_MAX_WINDOW_DAYS);
  return {
    rangeEnd: nextEnd,
    rangeStart: trimmedStart > preserveDate ? preserveDate : trimmedStart,
  };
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

function canStartExtensionInDirection(params: {
  readonly direction: CalendarAgendaDirection;
  readonly emptyBackwardSteps: number;
  readonly emptyForwardSteps: number;
  readonly rangeEnd: string;
  readonly rangeStart: string;
}): boolean {
  if (params.direction === "backward") {
    return (
      params.emptyBackwardSteps < AGENDA_MAX_EMPTY_AUTO_STEPS &&
      params.rangeStart > MIN_CALENDAR_ISO_DATE
    );
  }
  return (
    params.emptyForwardSteps < AGENDA_MAX_EMPTY_AUTO_STEPS &&
    params.rangeEnd < MAX_CALENDAR_ISO_DATE
  );
}

function startAgendaExtension(params: {
  readonly anchorDate: string;
  readonly direction: CalendarAgendaDirection;
  readonly emptyBackwardSteps: number;
  readonly emptyForwardSteps: number;
  readonly firstRenderedDay: string | null;
  readonly jumpId: number;
  readonly lastRenderedDay: string | null;
  readonly rangeEnd: string;
  readonly rangeStart: string;
}): CalendarAgendaState | null {
  if (!canStartExtensionInDirection(params)) {
    return null;
  }
  const nextRange = extendAgendaRange({
    direction: params.direction,
    preserveDate: params.anchorDate,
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
    anchorDate: params.anchorDate,
    direction: params.direction,
    emptyBackwardSteps: params.emptyBackwardSteps,
    emptyForwardSteps: params.emptyForwardSteps,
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
  const emptyBackwardSteps =
    state.direction === "backward"
      ? foundInDirection
        ? 0
        : state.emptyBackwardSteps + 1
      : state.emptyBackwardSteps;
  const emptyForwardSteps =
    state.direction === "forward"
      ? foundInDirection
        ? 0
        : state.emptyForwardSteps + 1
      : state.emptyForwardSteps;

  if (!foundInDirection && event.stillAtEdge) {
    const chained = startAgendaExtension({
      anchorDate: state.anchorDate,
      direction: state.direction,
      emptyBackwardSteps,
      emptyForwardSteps,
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
    emptyBackwardSteps,
    emptyForwardSteps,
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
    emptyBackwardSteps: 0,
    emptyForwardSteps: 0,
    jumpId: state.jumpId,
    rangeEnd: state.rangeEnd,
    rangeStart: state.rangeStart,
    status: "browsing",
  };
}

function handleClearEmptyStepsEvent(
  state: CalendarAgendaState,
  direction: CalendarAgendaDirection,
): CalendarAgendaState {
  if (state.status !== "browsing") {
    return state;
  }
  if (direction === "backward") {
    return state.emptyBackwardSteps === 0
      ? state
      : { ...state, emptyBackwardSteps: 0 };
  }
  return state.emptyForwardSteps === 0
    ? state
    : { ...state, emptyForwardSteps: 0 };
}

function handleQueryFailedEvent(
  state: CalendarAgendaState,
  rangeStart: string,
  rangeEnd: string,
): CalendarAgendaState {
  if (
    state.status === "browsing" ||
    state.rangeStart !== rangeStart ||
    state.rangeEnd !== rangeEnd
  ) {
    return state;
  }
  return {
    anchorDate: state.anchorDate,
    emptyBackwardSteps:
      state.status === "extending" ? state.emptyBackwardSteps : 0,
    emptyForwardSteps:
      state.status === "extending" ? state.emptyForwardSteps : 0,
    jumpId: state.jumpId,
    rangeEnd: state.rangeEnd,
    rangeStart: state.rangeStart,
    status: "browsing",
  };
}

export function transitionCalendarAgendaState(
  state: CalendarAgendaState,
  event: CalendarAgendaEvent,
): CalendarAgendaState {
  switch (event.type) {
    case "navigate":
      return handleNavigateEvent(state, event.targetDate);
    case "jump-settled":
      return handleJumpSettledEvent(state, event.jumpId);
    case "visible-day-changed":
      if (state.status !== "browsing" || state.anchorDate === event.dateIso) {
        return state;
      }
      return { ...state, anchorDate: clampIsoDate(event.dateIso) };
    case "clear-empty-steps":
      return handleClearEmptyStepsEvent(state, event.direction);
    case "reach-edge":
      if (state.status !== "browsing") {
        return state;
      }
      return (
        startAgendaExtension({
          anchorDate: state.anchorDate,
          direction: event.direction,
          emptyBackwardSteps: state.emptyBackwardSteps,
          emptyForwardSteps: state.emptyForwardSteps,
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
      return handleQueryFailedEvent(state, event.rangeStart, event.rangeEnd);
    default: {
      const unreachable: never = event;
      throw new Error(`Unknown calendar agenda event ${String(unreachable)}`);
    }
  }
}
