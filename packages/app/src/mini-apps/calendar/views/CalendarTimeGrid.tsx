import { useLongPress } from "@tearleads/windowing";
import {
  type CalendarDateContextMenuHandler,
  handleDelegatedCalendarDateContextMenu,
} from "../context-menu/CalendarContextMenu";
import { useCalendarSwipeNavigation } from "../hooks/useCalendarSwipeNavigation";
import { CALENDAR_LABELS } from "../labels";
import {
  buildTimedBlocksForDay,
  type CalendarRenderedOccurrence,
  formatCalendarDayLabel,
} from "../model/calendarViewModel";

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);

function formatHourLabel(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

function CalendarTimeGridDayHeader(params: {
  readonly dayIso: string;
  readonly isToday: boolean;
  readonly onDateContextMenu: CalendarDateContextMenuHandler;
  readonly onOpenDay?: ((dateIso: string) => void) | undefined;
}) {
  const { dayIso, isToday, onDateContextMenu, onOpenDay } = params;
  const className = isToday
    ? "calendar-timegrid-day-head calendar-timegrid-day-head--today"
    : "calendar-timegrid-day-head";

  if (!onOpenDay) {
    return (
      <div
        aria-current={isToday ? "date" : undefined}
        className={`${className} calendar-timegrid-day-head--static`}
        data-context-menu="true"
        data-date={dayIso}
      >
        {formatCalendarDayLabel(dayIso)}
      </div>
    );
  }

  return (
    <button
      aria-current={isToday ? "date" : undefined}
      className={className}
      data-context-menu="true"
      data-date={dayIso}
      onClick={() => onOpenDay(dayIso)}
      onContextMenu={(event) => onDateContextMenu(event, dayIso)}
      type="button"
    >
      {formatCalendarDayLabel(dayIso)}
    </button>
  );
}

function CalendarAllDayStrip(params: {
  readonly days: ReadonlyArray<string>;
  readonly entriesByDay: ReadonlyMap<
    string,
    ReadonlyArray<CalendarRenderedOccurrence>
  >;
  readonly onOpenEntry: (entry: CalendarRenderedOccurrence) => void;
}) {
  const { days, entriesByDay, onOpenEntry } = params;
  return (
    <div className="calendar-timegrid-allday">
      <div className="calendar-timegrid-gutter-label">
        {CALENDAR_LABELS.allDay}
      </div>
      <div
        className="calendar-timegrid-allday-cols"
        style={{
          gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))`,
        }}
      >
        {days.map((dayIso) => {
          const allDay = (entriesByDay.get(dayIso) ?? []).filter(
            (entry) => entry.occurrence.allDay || !entry.occurrence.startTime,
          );
          return (
            <div
              key={dayIso}
              className="calendar-timegrid-allday-cell"
              data-context-menu="true"
              data-date={dayIso}
            >
              {allDay.map((entry) => (
                <button
                  key={entry.occurrence.occurrenceKey}
                  className="calendar-event-chip"
                  data-calendar-entry="true"
                  onClick={() => onOpenEntry(entry)}
                  style={{ borderInlineStartColor: entry.colorCssVar }}
                  title={entry.occurrence.item.title}
                  type="button"
                >
                  <span className="calendar-event-chip-title">
                    {entry.occurrence.item.title}
                  </span>
                </button>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function CalendarDayTimeColumn(params: {
  readonly canCreateEvent: boolean;
  readonly dayIso: string;
  readonly entries: ReadonlyArray<CalendarRenderedOccurrence>;
  readonly onCreateAtSlot: (dateIso: string, startTime: string) => void;
  readonly onDateContextMenu: CalendarDateContextMenuHandler;
  readonly onOpenEntry: (entry: CalendarRenderedOccurrence) => void;
}) {
  const {
    canCreateEvent,
    dayIso,
    entries,
    onCreateAtSlot,
    onDateContextMenu,
    onOpenEntry,
  } = params;
  const blocks = buildTimedBlocksForDay(entries, dayIso);

  return (
    <div
      className="calendar-timegrid-day-col"
      data-context-menu="true"
      data-date={dayIso}
    >
      {HOURS.map((hour) => {
        const startTime = formatHourLabel(hour);
        return (
          <button
            key={hour}
            aria-label={`Add event on ${dayIso} at ${startTime}`}
            className="calendar-timegrid-slot"
            data-start-time={startTime}
            disabled={!canCreateEvent}
            onClick={() => onCreateAtSlot(dayIso, startTime)}
            onContextMenu={(event) =>
              onDateContextMenu(event, dayIso, startTime)
            }
            type="button"
          />
        );
      })}
      {blocks.map((block) => {
        const widthPercent = 100 / block.columnCount;
        const startPercent = block.columnIndex * widthPercent;
        return (
          <button
            key={block.entry.occurrence.occurrenceKey}
            className="calendar-timegrid-event"
            data-calendar-entry="true"
            onClick={() => onOpenEntry(block.entry)}
            style={{
              borderInlineStartColor: block.entry.colorCssVar,
              height: `${block.heightPercent}%`,
              insetInlineStart: `calc(${startPercent}% + var(--space-2xs))`,
              top: `${block.topPercent}%`,
              width: `calc(${widthPercent}% - var(--space-xs))`,
            }}
            title={block.entry.occurrence.item.title}
            type="button"
          >
            <span className="calendar-timegrid-event-time">
              {block.entry.occurrence.startTime}
            </span>
            <span className="calendar-timegrid-event-title">
              {block.entry.occurrence.item.title}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function CalendarTimeGrid(params: {
  readonly canCreateEvent: boolean;
  readonly days: ReadonlyArray<string>;
  readonly entriesByDay: ReadonlyMap<
    string,
    ReadonlyArray<CalendarRenderedOccurrence>
  >;
  readonly label: string;
  readonly onCreateAtSlot: (dateIso: string, startTime: string) => void;
  readonly onDateContextMenu: CalendarDateContextMenuHandler;
  readonly onNext: () => void;
  readonly onOpenDay?: ((dateIso: string) => void) | undefined;
  readonly onOpenEntry: (entry: CalendarRenderedOccurrence) => void;
  readonly onPrev: () => void;
  readonly todayIso: string;
}) {
  const {
    canCreateEvent,
    days,
    entriesByDay,
    label,
    onCreateAtSlot,
    onDateContextMenu,
    onNext,
    onOpenDay,
    onOpenEntry,
    onPrev,
    todayIso,
  } = params;
  const longPress = useLongPress(true, { emulateRightClick: true });
  const swipeRef = useCalendarSwipeNavigation<HTMLElement>({ onNext, onPrev });

  return (
    <section
      {...longPress}
      ref={swipeRef}
      aria-label={label}
      className="calendar-timegrid"
      onContextMenu={(event) =>
        handleDelegatedCalendarDateContextMenu(event, onDateContextMenu)
      }
    >
      <div className="calendar-timegrid-header">
        <div className="calendar-timegrid-gutter-label" />
        <div
          className="calendar-timegrid-header-cols"
          style={{
            gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))`,
          }}
        >
          {days.map((dayIso) => (
            <CalendarTimeGridDayHeader
              key={dayIso}
              dayIso={dayIso}
              isToday={dayIso === todayIso}
              onDateContextMenu={onDateContextMenu}
              onOpenDay={onOpenDay}
            />
          ))}
        </div>
      </div>
      <CalendarAllDayStrip
        days={days}
        entriesByDay={entriesByDay}
        onOpenEntry={onOpenEntry}
      />
      <div className="calendar-timegrid-scroll">
        <div className="calendar-timegrid-body">
          <div className="calendar-timegrid-hours">
            {HOURS.map((hour) => (
              <div key={hour} className="calendar-timegrid-hour-label">
                {formatHourLabel(hour)}
              </div>
            ))}
          </div>
          <div
            className="calendar-timegrid-cols"
            style={{
              gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))`,
            }}
          >
            {days.map((dayIso) => (
              <CalendarDayTimeColumn
                key={dayIso}
                canCreateEvent={canCreateEvent}
                dayIso={dayIso}
                entries={entriesByDay.get(dayIso) ?? []}
                onCreateAtSlot={onCreateAtSlot}
                onDateContextMenu={onDateContextMenu}
                onOpenEntry={onOpenEntry}
              />
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
