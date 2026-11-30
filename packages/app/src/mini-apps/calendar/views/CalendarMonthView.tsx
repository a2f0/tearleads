import { useMemo } from "react";
import type { CalendarWeekStart } from "../model/calendarPreferences";
import {
  buildCalendarMonthGrid,
  type CalendarRenderedOccurrence,
  getWeekdayHeaders,
} from "../model/calendarViewModel";

const MAX_PILLS_PER_CELL = 3;

export function CalendarMonthView(params: {
  readonly anchorDate: string;
  readonly canCreateEvent: boolean;
  readonly entriesByDay: ReadonlyMap<
    string,
    ReadonlyArray<CalendarRenderedOccurrence>
  >;
  readonly onCreateAtDate: (dateIso: string) => void;
  readonly onOpenDay: (dateIso: string) => void;
  readonly onOpenEntry: (entry: CalendarRenderedOccurrence) => void;
  readonly todayIso: string;
  readonly weekStartsOn: CalendarWeekStart;
}) {
  const {
    anchorDate,
    canCreateEvent,
    entriesByDay,
    onCreateAtDate,
    onOpenDay,
    onOpenEntry,
    todayIso,
    weekStartsOn,
  } = params;

  const weekdays = getWeekdayHeaders(weekStartsOn);
  const cells = useMemo(
    () => buildCalendarMonthGrid(anchorDate, todayIso, weekStartsOn),
    [anchorDate, todayIso, weekStartsOn],
  );

  return (
    <section aria-label="Month grid" className="calendar-month">
      <div className="calendar-month-weekdays">
        {weekdays.map((label) => (
          <div key={label} className="calendar-month-weekday">
            {label}
          </div>
        ))}
      </div>
      <div className="calendar-month-grid">
        {cells.map((cell) => {
          const entries = entriesByDay.get(cell.dateIso) ?? [];
          const visible = entries.slice(0, MAX_PILLS_PER_CELL);
          const overflow = entries.length - visible.length;
          return (
            <div
              key={cell.dateIso}
              className={[
                "calendar-month-cell",
                !cell.inCurrentMonth && "calendar-month-cell--outside",
                cell.isToday && "calendar-month-cell--today",
              ]
                .filter(Boolean)
                .join(" ")}
              data-date={cell.dateIso}
            >
              <div className="calendar-month-cell-header">
                <button
                  aria-current={cell.isToday ? "date" : undefined}
                  aria-label={`View ${cell.dateIso}`}
                  className={
                    cell.isToday
                      ? "calendar-month-day-btn calendar-month-day-btn--today"
                      : "calendar-month-day-btn"
                  }
                  onClick={() => onOpenDay(cell.dateIso)}
                  type="button"
                >
                  {cell.dayNumber}
                </button>
                {canCreateEvent ? (
                  <button
                    aria-label={`Add event on ${cell.dateIso}`}
                    className="calendar-month-add-btn"
                    onClick={() => onCreateAtDate(cell.dateIso)}
                    type="button"
                  >
                    +
                  </button>
                ) : null}
              </div>
              <div className="calendar-month-cell-items">
                {visible.map((entry) => (
                  <button
                    key={entry.occurrence.occurrenceKey}
                    className="calendar-event-chip"
                    onClick={() => onOpenEntry(entry)}
                    style={{ borderInlineStartColor: entry.colorCssVar }}
                    title={entry.occurrence.item.title}
                    type="button"
                  >
                    {!entry.occurrence.allDay && entry.occurrence.startTime ? (
                      <span className="calendar-event-chip-time">
                        {entry.occurrence.startTime}
                      </span>
                    ) : null}
                    <span className="calendar-event-chip-title">
                      {entry.occurrence.item.title}
                    </span>
                  </button>
                ))}
                {overflow > 0 ? (
                  <button
                    className="calendar-month-more-btn"
                    onClick={() => onOpenDay(cell.dateIso)}
                    type="button"
                  >
                    +{overflow} more
                  </button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
