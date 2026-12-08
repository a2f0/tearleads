import { localTodayIso } from "@tearleads/app-domain/document-types/calendar/calendarRecurrence";
import {
  type Dispatch,
  useCallback,
  useEffect,
  useReducer,
  useState,
} from "react";
import {
  type CalendarAgendaEvent,
  createInitialCalendarAgendaState,
  transitionCalendarAgendaState,
} from "../model/calendarAgendaMachine";
import type { CalendarViewMode } from "../model/calendarPreferences";

function msUntilNextLocalMidnight(): number {
  const now = new Date();
  const nextMidnight = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
    0,
    0,
    1,
  );
  return Math.max(1000, nextMidnight.getTime() - now.getTime());
}

function useCalendarTodayIso(): string {
  const [todayIso, setTodayIso] = useState<string>(() => localTodayIso());

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refresh = () => {
      const next = localTodayIso();
      setTodayIso((current) => (current === next ? current : next));
    };
    const scheduleMidnight = () => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        refresh();
        scheduleMidnight();
      }, msUntilNextLocalMidnight());
    };
    scheduleMidnight();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      if (timer !== null) clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);

  return todayIso;
}

export function useCalendarAgendaReducer() {
  const todayIso = useCalendarTodayIso();
  const [agendaState, dispatchAgenda] = useReducer(
    transitionCalendarAgendaState,
    todayIso,
    createInitialCalendarAgendaState,
  );
  return {
    agendaState,
    anchorDate: agendaState.anchorDate,
    dispatchAgenda,
    todayIso,
  };
}

export function useCalendarNavigationActions(params: {
  readonly dispatchAgenda: Dispatch<CalendarAgendaEvent>;
  readonly isQueryError: boolean;
  readonly onRetryQuery: () => void;
  readonly setViewPreference: (nextView: CalendarViewMode) => void;
  readonly view: CalendarViewMode;
}) {
  const {
    dispatchAgenda,
    isQueryError,
    onRetryQuery,
    setViewPreference,
    view,
  } = params;
  const maybeRetry = useCallback(() => {
    if (isQueryError) {
      onRetryQuery();
    }
  }, [isQueryError, onRetryQuery]);

  const goNext = useCallback(() => {
    maybeRetry();
    dispatchAgenda({ delta: 1, type: "step", view });
  }, [dispatchAgenda, maybeRetry, view]);
  const goPrev = useCallback(() => {
    maybeRetry();
    dispatchAgenda({ delta: -1, type: "step", view });
  }, [dispatchAgenda, maybeRetry, view]);
  const goToday = useCallback(() => {
    maybeRetry();
    dispatchAgenda({ targetDate: localTodayIso(), type: "navigate" });
  }, [dispatchAgenda, maybeRetry]);
  const selectDate = useCallback(
    (dateIso: string) => {
      maybeRetry();
      dispatchAgenda({ targetDate: dateIso, type: "navigate" });
    },
    [dispatchAgenda, maybeRetry],
  );
  const setView = useCallback(
    (nextView: CalendarViewMode) => {
      maybeRetry();
      if (nextView === "agenda" && view !== "agenda") {
        dispatchAgenda({ type: "enter-agenda" });
      }
      setViewPreference(nextView);
    },
    [dispatchAgenda, maybeRetry, setViewPreference, view],
  );

  return { goNext, goPrev, goToday, selectDate, setView };
}
