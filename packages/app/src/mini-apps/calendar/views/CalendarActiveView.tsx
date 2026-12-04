import { useCallback, useMemo } from "react";
import type { CalendarDateContextMenuHandler } from "../context-menu/CalendarContextMenu";
import type { CalendarController } from "../hooks/useCalendarController";
import {
  type CalendarRenderedOccurrence,
  listDatesInRange,
} from "../model/calendarViewModel";
import { CalendarAgendaView } from "./CalendarAgendaView";
import { CalendarMonthView } from "./CalendarMonthView";
import { CalendarTimeGrid } from "./CalendarTimeGrid";

export function CalendarActiveView(params: {
  readonly controller: CalendarController;
  readonly hasWritableCalendar: boolean;
  readonly onCreateEventAt: (
    dateIso: string,
    startTime?: string | null,
  ) => void;
  readonly onDateContextMenu: CalendarDateContextMenuHandler;
  readonly onOpenEntry: (entry: CalendarRenderedOccurrence) => void;
}) {
  const {
    controller,
    hasWritableCalendar,
    onCreateEventAt,
    onDateContextMenu,
    onOpenEntry,
  } = params;
  const { anchorDate, entriesByDay, preferences, todayIso, visibleRange } =
    controller;
  const weekDays = useMemo(
    () => listDatesInRange(visibleRange.rangeStart, visibleRange.rangeEnd),
    [visibleRange.rangeEnd, visibleRange.rangeStart],
  );
  const openDay = useCallback(
    (dateIso: string) => {
      controller.selectDate(dateIso);
      controller.setView("day");
    },
    [controller],
  );

  // Props every grid view takes, including the two-finger swipe's steps.
  const gridProps = {
    canCreateEvent: hasWritableCalendar,
    entriesByDay,
    onDateContextMenu,
    onNext: controller.goNext,
    onOpenEntry,
    onPrev: controller.goPrev,
    todayIso,
  };

  switch (preferences.view) {
    case "month":
      return (
        <CalendarMonthView
          {...gridProps}
          anchorDate={anchorDate}
          onCreateAtDate={onCreateEventAt}
          onOpenDay={openDay}
          weekStartsOn={preferences.weekStartsOn}
        />
      );
    case "week":
      return (
        <CalendarTimeGrid
          {...gridProps}
          days={weekDays}
          label="Week grid"
          onCreateAtSlot={onCreateEventAt}
          onOpenDay={openDay}
        />
      );
    case "day":
      return (
        <CalendarTimeGrid
          {...gridProps}
          days={[anchorDate]}
          label="Day grid"
          onCreateAtSlot={onCreateEventAt}
        />
      );
    case "agenda":
      return (
        <CalendarAgendaView
          entriesByDay={entriesByDay}
          infinite={controller.agendaInfinite}
          onDateContextMenu={onDateContextMenu}
          onOpenEntry={onOpenEntry}
          rangeEnd={visibleRange.rangeEnd}
          rangeStart={visibleRange.rangeStart}
          sourcesByLocalId={controller.sourcesByLocalId}
          todayIso={todayIso}
        />
      );
  }
}
