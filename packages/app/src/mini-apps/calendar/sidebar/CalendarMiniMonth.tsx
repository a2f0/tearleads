import { useEffect, useMemo, useRef, useState } from "react";
import {
  CaretLeftIcon,
  CaretRightIcon,
} from "../../../components/icons/themedIcons";
import { MiniAppButton } from "../../../components/mini-app/MiniAppLayout";
import {
  addMonthsAnchoredIso,
  startOfMonthIso,
} from "../../../document-types/calendar/calendarRecurrence";
import type { CalendarWeekStart } from "../model/calendarPreferences";
import {
  buildCalendarMonthGrid,
  formatCalendarHeading,
  getWeekdayHeaders,
} from "../model/calendarViewModel";

export function CalendarMiniMonth(params: {
  readonly anchorDate: string;
  readonly onSelectDate: (dateIso: string) => void;
  readonly todayIso: string;
  readonly weekStartsOn: CalendarWeekStart;
}) {
  const { anchorDate, onSelectDate, todayIso, weekStartsOn } = params;
  const anchorMonth = startOfMonthIso(anchorDate);
  const lastAnchorMonthRef = useRef(anchorMonth);
  const [monthCursor, setMonthCursor] = useState<string>(anchorMonth);
  useEffect(() => {
    if (lastAnchorMonthRef.current !== anchorMonth) {
      lastAnchorMonthRef.current = anchorMonth;
      setMonthCursor(anchorMonth);
    }
  }, [anchorMonth]);
  const cells = useMemo(
    () => buildCalendarMonthGrid(monthCursor, todayIso, weekStartsOn),
    [monthCursor, todayIso, weekStartsOn],
  );
  const weekdays = getWeekdayHeaders(weekStartsOn);
  const heading = formatCalendarHeading("month", monthCursor, weekStartsOn);

  return (
    <section aria-label="Mini calendar" className="calendar-mini-month">
      <div className="calendar-mini-month-header">
        <strong className="calendar-mini-month-title">{heading}</strong>
        <div className="calendar-mini-month-nav">
          <MiniAppButton
            aria-label="Previous month"
            onClick={() =>
              setMonthCursor((current) => addMonthsAnchoredIso(current, -1))
            }
            type="button"
            variant="ghost"
          >
            <CaretLeftIcon aria-hidden size={14} />
          </MiniAppButton>
          <MiniAppButton
            aria-label="Next month"
            onClick={() =>
              setMonthCursor((current) => addMonthsAnchoredIso(current, 1))
            }
            type="button"
            variant="ghost"
          >
            <CaretRightIcon aria-hidden size={14} />
          </MiniAppButton>
        </div>
      </div>
      <div className="calendar-mini-month-grid">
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
              onClick={() => {
                setMonthCursor(startOfMonthIso(cell.dateIso));
                onSelectDate(cell.dateIso);
              }}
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
