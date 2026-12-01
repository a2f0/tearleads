import { useCallback, useEffect, useReducer, useState } from "react";
import { localTodayIso } from "../../../document-types/calendar/calendarRecurrence";
import {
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

export function useCalendarNavigationState(params: {
  readonly onRetryFailedQuery: () => void;
  readonly setViewPreference: (nextView: CalendarViewMode) => void;
  readonly view: CalendarViewMode;
}) {
  const { onRetryFailedQuery, setViewPreference, view } = params;
  const todayIso = useCalendarTodayIso();
  const [agendaState, dispatchAgenda] = useReducer(
    transitionCalendarAgendaState,
    todayIso,
    createInitialCalendarAgendaState,
  );
  const { anchorDate } = agendaState;
  const goNext = useCallback(() => {
    onRetryFailedQuery();
    dispatchAgenda({ delta: 1, type: "step", view });
  }, [onRetryFailedQuery, view]);
  const goPrev = useCallback(() => {
    onRetryFailedQuery();
    dispatchAgenda({ delta: -1, type: "step", view });
  }, [onRetryFailedQuery, view]);
  const goToday = useCallback(() => {
    onRetryFailedQuery();
    dispatchAgenda({ targetDate: localTodayIso(), type: "navigate" });
  }, [onRetryFailedQuery]);
  const selectDate = useCallback(
    (dateIso: string) => {
      onRetryFailedQuery();
      dispatchAgenda({ targetDate: dateIso, type: "navigate" });
    },
    [onRetryFailedQuery],
  );
  const setView = useCallback(
    (nextView: CalendarViewMode) => {
      onRetryFailedQuery();
      if (nextView === "agenda" && view !== "agenda") {
        dispatchAgenda({ type: "enter-agenda" });
      }
      setViewPreference(nextView);
    },
    [onRetryFailedQuery, setViewPreference, view],
  );

  return {
    agendaState,
    anchorDate,
    dispatchAgenda,
    goNext,
    goPrev,
    goToday,
    selectDate,
    setView,
    todayIso,
  };
}
