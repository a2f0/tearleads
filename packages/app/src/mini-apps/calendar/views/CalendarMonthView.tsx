import { useLongPress } from "@tearleads/windowing";
import { useMemo } from "react";
import { PlusIcon } from "../../../components/icons/themedIcons";
import {
  type CalendarDateContextMenuHandler,
  handleDelegatedCalendarDateContextMenu,
} from "../context-menu/CalendarContextMenu";
import { useCalendarSwipeNavigation } from "../hooks/useCalendarSwipeNavigation";
import type { CalendarWeekStart } from "../model/calendarPreferences";
import {
  buildCalendarMonthGrid,
  type CalendarMonthCell,
  type CalendarRenderedOccurrence,
  getWeekdayHeaders,
} from "../model/calendarViewModel";

const MAX_PILLS_PER_CELL = 3;

function CalendarMonthDayCell(params: {
  readonly canCreateEvent: boolean;
  readonly cell: CalendarMonthCell;
  readonly entries: ReadonlyArray<CalendarRenderedOccurrence>;
  readonly onCreateAtDate: (dateIso: string) => void;
  readonly onDateContextMenu: CalendarDateContextMenuHandler;
  readonly onOpenDay: (dateIso: string) => void;
  readonly onOpenEntry: (entry: CalendarRenderedOccurrence) => void;
}) {
  const {
    canCreateEvent,
    cell,
    entries,
    onCreateAtDate,
    onDateContextMenu,
    onOpenDay,
    onOpenEntry,
  } = params;
  const visible = entries.slice(0, MAX_PILLS_PER_CELL);
  const overflow = entries.length - visible.length;

  return (
    <div
      className={[
        "calendar-month-cell",
        !cell.inCurrentMonth && "calendar-month-cell--outside",
        cell.isToday && "calendar-month-cell--today",
      ]
        .filter(Boolean)
        .join(" ")}
      data-context-menu="true"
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
          onContextMenu={(event) => onDateContextMenu(event, cell.dateIso)}
          type="button"
        >
          {cell.dayNumber}
        </button>
        {canCreateEvent ? (
          <button
            aria-label={`Add event on ${cell.dateIso}`}
            className="icon-button calendar-month-add-btn"
            onClick={() => onCreateAtDate(cell.dateIso)}
            onContextMenu={(event) => onDateContextMenu(event, cell.dateIso)}
            type="button"
          >
            <PlusIcon aria-hidden size={18} />
          </button>
        ) : null}
      </div>
      <div className="calendar-month-cell-items">
        {visible.map((entry) => (
          <button
            key={entry.occurrence.occurrenceKey}
            className="calendar-event-chip"
            data-calendar-entry="true"
            onClick={() => onOpenEntry(entry)}
            style={{ backgroundColor: entry.colorCssVar }}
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
            data-calendar-entry="true"
            onClick={() => onOpenDay(cell.dateIso)}
            type="button"
          >
            +{overflow} more
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function CalendarMonthView(params: {
  readonly anchorDate: string;
  readonly canCreateEvent: boolean;
  readonly entriesByDay: ReadonlyMap<
    string,
    ReadonlyArray<CalendarRenderedOccurrence>
  >;
  readonly onCreateAtDate: (dateIso: string) => void;
  readonly onDateContextMenu: CalendarDateContextMenuHandler;
  readonly onNext: () => void;
  readonly onOpenDay: (dateIso: string) => void;
  readonly onOpenEntry: (entry: CalendarRenderedOccurrence) => void;
  readonly onPrev: () => void;
  readonly todayIso: string;
  readonly weekStartsOn: CalendarWeekStart;
}) {
  const {
    anchorDate,
    canCreateEvent,
    entriesByDay,
    onCreateAtDate,
    onDateContextMenu,
    onNext,
    onOpenDay,
    onOpenEntry,
    onPrev,
    todayIso,
    weekStartsOn,
  } = params;

  const longPress = useLongPress(true, { emulateRightClick: true });
  // The month grid has no hours to scroll, so a vertical wheel (a mouse
  // wheel, or two fingers up or down) also steps the month.
  const swipeRef = useCalendarSwipeNavigation<HTMLElement>({
    onNext,
    onPrev,
    vertical: true,
  });
  const weekdays = getWeekdayHeaders(weekStartsOn);
  const cells = useMemo(
    () => buildCalendarMonthGrid(anchorDate, todayIso, weekStartsOn),
    [anchorDate, todayIso, weekStartsOn],
  );

  return (
    <section
      ref={swipeRef}
      aria-label="Month grid"
      className="calendar-month"
      onContextMenu={(event) =>
        handleDelegatedCalendarDateContextMenu(event, onDateContextMenu)
      }
    >
      <div className="calendar-month-weekdays">
        {weekdays.map((label) => (
          <div key={label} className="calendar-month-weekday">
            {label}
          </div>
        ))}
      </div>
      <div {...longPress} className="calendar-month-grid">
        {cells.map((cell) => (
          <CalendarMonthDayCell
            key={cell.dateIso}
            canCreateEvent={canCreateEvent}
            cell={cell}
            entries={entriesByDay.get(cell.dateIso) ?? []}
            onCreateAtDate={onCreateAtDate}
            onDateContextMenu={onDateContextMenu}
            onOpenDay={onOpenDay}
            onOpenEntry={onOpenEntry}
          />
        ))}
      </div>
    </section>
  );
}
