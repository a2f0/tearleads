import {
  addMonthsAnchoredIso,
  startOfMonthIso,
} from "@tearleads/app-domain/document-types/calendar/calendarRecurrence";
import type { CalendarViewMode } from "./calendarPreferences";
import { addDaysClampedIso, clampIsoDate } from "./calendarRange";

export type CalendarAgendaDirection = "backward" | "forward";

export type CalendarAgendaState =
  | {
      readonly anchorDate: string;
      readonly jumpId: number;
      readonly status: "jumping";
      readonly targetDate: string;
      readonly windowCenterDate: string;
    }
  | {
      readonly anchorDate: string;
      readonly jumpId: number;
      readonly status: "awaiting-data";
      readonly targetDate: string;
      readonly windowCenterDate: string;
    }
  | {
      readonly anchorDate: string;
      readonly jumpId: number;
      readonly status: "awaiting-layout";
      readonly targetDate: string;
      readonly windowCenterDate: string;
    }
  | {
      readonly anchorDate: string;
      readonly jumpId: number;
      readonly status: "browsing";
      readonly windowCenterDate: string;
    };

export type CalendarAgendaEvent =
  | { readonly type: "enter-agenda" }
  | {
      readonly hasLayout: boolean;
      readonly jumpId: number;
      readonly type: "jump-settled";
    }
  | { readonly jumpId: number; readonly type: "layout-measured" }
  | { readonly targetDate: string; readonly type: "navigate" }
  | { readonly type: "query-failed" }
  | {
      readonly nextCenterDate: string;
      readonly type: "shift-window";
    }
  | {
      readonly delta: -1 | 1;
      readonly type: "step";
      readonly view: CalendarViewMode;
    }
  | { readonly type: "user-scrolled" }
  | { readonly dateIso: string; readonly type: "visible-day-changed" };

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
  return {
    anchorDate: targetDate,
    jumpId: 1,
    status: "jumping",
    targetDate,
    windowCenterDate: targetDate,
  };
}

function handleNavigate(
  state: CalendarAgendaState,
  rawTargetDate: string,
): CalendarAgendaState {
  const targetDate = clampIsoDate(rawTargetDate);
  return {
    anchorDate: targetDate,
    jumpId: state.jumpId + 1,
    status: "jumping",
    targetDate,
    windowCenterDate: targetDate,
  };
}

function handleJumpSettled(
  state: CalendarAgendaState,
  jumpId: number,
  hasLayout: boolean,
): CalendarAgendaState {
  if (
    (state.status !== "jumping" && state.status !== "awaiting-data") ||
    state.jumpId !== jumpId
  ) {
    return state;
  }
  if (!hasLayout) {
    return {
      anchorDate: state.anchorDate,
      jumpId: state.jumpId,
      status: "awaiting-layout",
      targetDate: state.targetDate,
      windowCenterDate: state.windowCenterDate,
    };
  }
  return {
    anchorDate: state.anchorDate,
    jumpId: state.jumpId,
    status: "browsing",
    windowCenterDate: state.windowCenterDate,
  };
}

function toBrowsingState(state: CalendarAgendaState): CalendarAgendaState {
  if (state.status === "browsing") {
    return state;
  }
  return {
    anchorDate: state.anchorDate,
    jumpId: state.jumpId,
    status: "browsing",
    windowCenterDate: state.windowCenterDate,
  };
}

function handleQueryFailed(state: CalendarAgendaState): CalendarAgendaState {
  if (state.status !== "jumping") {
    return state;
  }
  return {
    anchorDate: state.anchorDate,
    jumpId: state.jumpId,
    status: "awaiting-data",
    targetDate: state.targetDate,
    windowCenterDate: state.windowCenterDate,
  };
}

function handleShiftWindow(
  state: CalendarAgendaState,
  rawNextCenter: string,
): CalendarAgendaState {
  if (state.status !== "browsing") {
    return state;
  }
  const nextCenter = clampIsoDate(rawNextCenter);
  return nextCenter === state.windowCenterDate
    ? state
    : { ...state, windowCenterDate: nextCenter };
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
      return state.status === "awaiting-layout" && state.jumpId === event.jumpId
        ? toBrowsingState(state)
        : state;
    case "user-scrolled":
      return state.status === "awaiting-layout" ||
        state.status === "awaiting-data"
        ? toBrowsingState(state)
        : state;
    case "query-failed":
      return handleQueryFailed(state);
    case "visible-day-changed":
      if (state.status === "jumping" || state.anchorDate === event.dateIso) {
        return state;
      }
      return {
        anchorDate: clampIsoDate(event.dateIso),
        jumpId: state.jumpId,
        status: "browsing",
        windowCenterDate: state.windowCenterDate,
      };
    case "shift-window":
      return handleShiftWindow(state, event.nextCenterDate);
    default: {
      const unreachable: never = event;
      throw new Error(`Unknown calendar agenda event ${String(unreachable)}`);
    }
  }
}
