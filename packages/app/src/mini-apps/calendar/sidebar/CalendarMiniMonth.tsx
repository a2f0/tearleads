import {
  addMonthsAnchoredIso,
  startOfMonthIso,
} from "@tearleads/app-domain/document-types/calendar/calendarRecurrence";
import { useLongPress } from "@tearleads/windowing";
import { useMemo, useState } from "react";
import {
  CaretLeftIcon,
  CaretRightIcon,
} from "../../../components/icons/themedIcons";
import { MiniAppButton } from "../../../components/mini-app/MiniAppLayout";
import type { CalendarDateContextMenuHandler } from "../context-menu/CalendarContextMenu";
import type { CalendarWeekStart } from "../model/calendarPreferences";
import {
  buildCalendarMonthGrid,
  formatCalendarHeading,
  getWeekdayHeaders,
} from "../model/calendarViewModel";

interface MiniMonthNavState {
  readonly anchorMonth: string;
  readonly cursorMonth: string;
}

export function CalendarMiniMonth(params: {
  readonly anchorDate: string;
  readonly onDateContextMenu: CalendarDateContextMenuHandler;
  readonly onSelectDate: (dateIso: string) => void;
  readonly todayIso: string;
  readonly weekStartsOn: CalendarWeekStart;
}) {
  const {
    anchorDate,
    onDateContextMenu,
    onSelectDate,
    todayIso,
    weekStartsOn,
  } = params;
  const longPress = useLongPress(true, { emulateRightClick: true });
  const anchorMonth = startOfMonthIso(anchorDate);
  const [nav, setNav] = useState<MiniMonthNavState>(() => ({
    anchorMonth,
    cursorMonth: anchorMonth,
  }));
  const monthCursor =
    nav.anchorMonth === anchorMonth ? nav.cursorMonth : anchorMonth;
  const cells = useMemo(
    () => buildCalendarMonthGrid(monthCursor, todayIso, weekStartsOn),
    [monthCursor, todayIso, weekStartsOn],
  );
  const weekdays = getWeekdayHeaders(weekStartsOn);
  const heading = formatCalendarHeading("month", monthCursor, weekStartsOn);

  const stepMonth = (delta: -1 | 1) => {
    setNav({
      anchorMonth,
      cursorMonth: addMonthsAnchoredIso(monthCursor, delta),
    });
  };

  return (
    <section aria-label="Mini calendar" className="calendar-mini-month">
      <div className="calendar-mini-month-header">
        <strong className="calendar-mini-month-title">{heading}</strong>
        <div className="calendar-mini-month-nav">
          <MiniAppButton
            aria-label="Previous month"
            className="icon-button"
            onClick={() => stepMonth(-1)}
            type="button"
            variant="ghost"
          >
            <CaretLeftIcon aria-hidden size={18} />
          </MiniAppButton>
          <MiniAppButton
            aria-label="Next month"
            className="icon-button"
            onClick={() => stepMonth(1)}
            type="button"
            variant="ghost"
          >
            <CaretRightIcon aria-hidden size={18} />
          </MiniAppButton>
        </div>
      </div>
      <div {...longPress} className="calendar-mini-month-grid">
        {weekdays.map((day) => (
          <span key={day} className="calendar-mini-month-weekday">
            {day.slice(0, 2)}
          </span>
        ))}
        {cells.map((cell) => {
          const selected = cell.dateIso === anchorDate;
          return (
            <button
              key={cell.dateIso}
              aria-current={cell.isToday ? "date" : undefined}
              aria-label={cell.dateIso}
              aria-pressed={selected}
              className={[
                "calendar-mini-month-day",
                !cell.inCurrentMonth && "calendar-mini-month-day--outside",
                cell.isToday && "calendar-mini-month-day--today",
                selected && "calendar-mini-month-day--selected",
              ]
                .filter(Boolean)
                .join(" ")}
              data-context-menu="true"
              onClick={() => {
                const targetMonth = startOfMonthIso(cell.dateIso);
                setNav({ anchorMonth: targetMonth, cursorMonth: targetMonth });
                onSelectDate(cell.dateIso);
              }}
              onContextMenu={(event) => onDateContextMenu(event, cell.dateIso)}
              type="button"
            >
              {cell.dayNumber}
            </button>
          );
        })}
      </div>
    </section>
  );
}
