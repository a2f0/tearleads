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
            <div key={dayIso} className="calendar-timegrid-allday-cell">
              {allDay.map((entry) => (
                <button
                  key={entry.occurrence.occurrenceKey}
                  className="calendar-event-chip"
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
  readonly onOpenEntry: (entry: CalendarRenderedOccurrence) => void;
}) {
  const { canCreateEvent, dayIso, entries, onCreateAtSlot, onOpenEntry } =
    params;
  const blocks = buildTimedBlocksForDay(entries, dayIso);

  return (
    <div className="calendar-timegrid-day-col" data-date={dayIso}>
      {HOURS.map((hour) => {
        const startTime = formatHourLabel(hour);
        return (
          <button
            key={hour}
            aria-label={`Add event on ${dayIso} at ${startTime}`}
            className="calendar-timegrid-slot"
            disabled={!canCreateEvent}
            onClick={() => onCreateAtSlot(dayIso, startTime)}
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
  readonly onOpenDay?: ((dateIso: string) => void) | undefined;
  readonly onOpenEntry: (entry: CalendarRenderedOccurrence) => void;
  readonly todayIso: string;
}) {
  const {
    canCreateEvent,
    days,
    entriesByDay,
    label,
    onCreateAtSlot,
    onOpenDay,
    onOpenEntry,
    todayIso,
  } = params;

  return (
    <section aria-label={label} className="calendar-timegrid">
      <div className="calendar-timegrid-header">
        <div className="calendar-timegrid-gutter-label" />
        <div
          className="calendar-timegrid-header-cols"
          style={{
            gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))`,
          }}
        >
          {days.map((dayIso) => {
            const isToday = dayIso === todayIso;
            return (
              <button
                key={dayIso}
                aria-current={isToday ? "date" : undefined}
                className={
                  isToday
                    ? "calendar-timegrid-day-head calendar-timegrid-day-head--today"
                    : "calendar-timegrid-day-head"
                }
                disabled={!onOpenDay}
                onClick={() => onOpenDay?.(dayIso)}
                type="button"
              >
                {formatCalendarDayLabel(dayIso)}
              </button>
            );
          })}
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
                onOpenEntry={onOpenEntry}
              />
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
