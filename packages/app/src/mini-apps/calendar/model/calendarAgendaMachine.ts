import {
  addDaysIso,
  addMonthsAnchoredIso,
  diffDaysIso,
  startOfMonthIso,
} from "../../../document-types/calendar/calendarRecurrence";
import type { CalendarViewMode } from "./calendarPreferences";

const RECURRENCE_INITIAL_PAST_DAYS = 365;
const RECURRENCE_INITIAL_FUTURE_DAYS = 365;
const RECURRENCE_STEP_DAYS = 365;

export const MIN_CALENDAR_ISO_DATE = "0001-01-01";
export const MAX_CALENDAR_ISO_DATE = "9999-12-31";

export interface CalendarVisibleRange {
  readonly rangeEnd: string;
  readonly rangeStart: string;
}

export const ALL_CALENDAR_DATES_RANGE: CalendarVisibleRange = {
  rangeEnd: MAX_CALENDAR_ISO_DATE,
  rangeStart: MIN_CALENDAR_ISO_DATE,
};

export type CalendarAgendaDirection = "backward" | "forward";

export type CalendarAgendaState =
  | {
      readonly anchorDate: string;
      readonly horizonEnd: string;
      readonly horizonStart: string;
      readonly jumpId: number;
      readonly status: "jumping";
      readonly targetDate: string;
    }
  | {
      readonly anchorDate: string;
      readonly horizonEnd: string;
      readonly horizonStart: string;
      readonly jumpId: number;
      readonly status: "awaiting-layout";
      readonly targetDate: string;
    }
  | {
      readonly anchorDate: string;
      readonly horizonEnd: string;
      readonly horizonStart: string;
      readonly jumpId: number;
      readonly status: "browsing";
    };

export type CalendarAgendaEvent =
  | { readonly type: "enter-agenda" }
  | {
      readonly currentHorizon: string;
      readonly direction: CalendarAgendaDirection;
      readonly type: "extend-horizon";
    }
  | {
      readonly hasLayout: boolean;
      readonly jumpId: number;
      readonly type: "jump-settled";
    }
  | { readonly jumpId: number; readonly type: "layout-measured" }
  | { readonly targetDate: string; readonly type: "navigate" }
  | {
      readonly delta: -1 | 1;
      readonly type: "step";
      readonly view: CalendarViewMode;
    }
  | { readonly type: "user-scrolled" }
  | { readonly dateIso: string; readonly type: "visible-day-changed" };

function clampIsoDate(dateIso: string): string {
  if (dateIso < MIN_CALENDAR_ISO_DATE) return MIN_CALENDAR_ISO_DATE;
  if (dateIso > MAX_CALENDAR_ISO_DATE) return MAX_CALENDAR_ISO_DATE;
  return dateIso;
}

export function addDaysClampedIso(dateIso: string, days: number): string {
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

function computeInitialRecurrenceHorizon(
  anchorDate: string,
): CalendarVisibleRange {
  const clamped = clampIsoDate(anchorDate);
  return {
    rangeEnd: addDaysClampedIso(clamped, RECURRENCE_INITIAL_FUTURE_DAYS),
    rangeStart: addDaysClampedIso(clamped, -RECURRENCE_INITIAL_PAST_DAYS),
  };
}

function expandHorizonToCoverTarget(
  horizonStart: string,
  horizonEnd: string,
  targetDate: string,
): CalendarVisibleRange {
  const targetWindow = computeInitialRecurrenceHorizon(targetDate);
  return {
    rangeEnd:
      targetWindow.rangeEnd > horizonEnd ? targetWindow.rangeEnd : horizonEnd,
    rangeStart:
      targetWindow.rangeStart < horizonStart
        ? targetWindow.rangeStart
        : horizonStart,
  };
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
  const horizon = computeInitialRecurrenceHorizon(targetDate);
  return {
    anchorDate: targetDate,
    horizonEnd: horizon.rangeEnd,
    horizonStart: horizon.rangeStart,
    jumpId: 1,
    status: "jumping",
    targetDate,
  };
}

function handleNavigate(
  state: CalendarAgendaState,
  rawTargetDate: string,
): CalendarAgendaState {
  const targetDate = clampIsoDate(rawTargetDate);
  const horizon = expandHorizonToCoverTarget(
    state.horizonStart,
    state.horizonEnd,
    targetDate,
  );
  return {
    anchorDate: targetDate,
    horizonEnd: horizon.rangeEnd,
    horizonStart: horizon.rangeStart,
    jumpId: state.jumpId + 1,
    status: "jumping",
    targetDate,
  };
}

function handleJumpSettled(
  state: CalendarAgendaState,
  jumpId: number,
  hasLayout: boolean,
): CalendarAgendaState {
  if (state.status !== "jumping" || state.jumpId !== jumpId) {
    return state;
  }
  if (!hasLayout) {
    return {
      anchorDate: state.anchorDate,
      horizonEnd: state.horizonEnd,
      horizonStart: state.horizonStart,
      jumpId: state.jumpId,
      status: "awaiting-layout",
      targetDate: state.targetDate,
    };
  }
  return {
    anchorDate: state.anchorDate,
    horizonEnd: state.horizonEnd,
    horizonStart: state.horizonStart,
    jumpId: state.jumpId,
    status: "browsing",
  };
}

function handleLayoutMeasured(
  state: CalendarAgendaState,
  jumpId: number,
): CalendarAgendaState {
  if (state.status !== "awaiting-layout" || state.jumpId !== jumpId) {
    return state;
  }
  return {
    anchorDate: state.anchorDate,
    horizonEnd: state.horizonEnd,
    horizonStart: state.horizonStart,
    jumpId: state.jumpId,
    status: "browsing",
  };
}

function handleExtendHorizon(
  state: CalendarAgendaState,
  direction: CalendarAgendaDirection,
  currentHorizon: string,
): CalendarAgendaState {
  if (state.status === "jumping") {
    return state;
  }
  const browsingBase = {
    anchorDate: state.anchorDate,
    horizonEnd: state.horizonEnd,
    horizonStart: state.horizonStart,
    jumpId: state.jumpId,
    status: "browsing" as const,
  };
  if (direction === "backward") {
    const baseline =
      currentHorizon < state.horizonStart ? currentHorizon : state.horizonStart;
    const nextStart = addDaysClampedIso(baseline, -RECURRENCE_STEP_DAYS);
    return nextStart === state.horizonStart
      ? state
      : { ...browsingBase, horizonStart: nextStart };
  }
  const baseline =
    currentHorizon > state.horizonEnd ? currentHorizon : state.horizonEnd;
  const nextEnd = addDaysClampedIso(baseline, RECURRENCE_STEP_DAYS);
  return nextEnd === state.horizonEnd
    ? state
    : { ...browsingBase, horizonEnd: nextEnd };
}

export function transitionCalendarAgendaState(
  state: CalendarAgendaState,
  event: CalendarAgendaEvent,
): CalendarAgendaState {
  switch (event.type) {
    case "enter-agenda":
      return handleNavigate(state, state.anchorDate);
    case "navigate":
      return handleNavigate(state, event.targetDate);
    case "step":
      return handleNavigate(
        state,
        stepCalendarAnchorDate(event.view, state.anchorDate, event.delta),
      );
    case "jump-settled":
      return handleJumpSettled(state, event.jumpId, event.hasLayout);
    case "layout-measured":
      return handleLayoutMeasured(state, event.jumpId);
    case "user-scrolled":
      if (state.status !== "awaiting-layout") {
        return state;
      }
      return {
        anchorDate: state.anchorDate,
        horizonEnd: state.horizonEnd,
        horizonStart: state.horizonStart,
        jumpId: state.jumpId,
        status: "browsing",
      };
    case "visible-day-changed": {
      if (state.status === "jumping" || state.anchorDate === event.dateIso) {
        return state;
      }
      return {
        anchorDate: clampIsoDate(event.dateIso),
        horizonEnd: state.horizonEnd,
        horizonStart: state.horizonStart,
        jumpId: state.jumpId,
        status: "browsing",
      };
    }
    case "extend-horizon":
      return handleExtendHorizon(state, event.direction, event.currentHorizon);
    default: {
      const unreachable: never = event;
      throw new Error(`Unknown calendar agenda event ${String(unreachable)}`);
    }
  }
}
