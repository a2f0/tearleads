import type { CalendarSourceRow } from "@tearleads/client-sdk";
import { useLongPress } from "@tearleads/windowing";
import {
  type CalendarDateContextMenuHandler,
  handleDelegatedCalendarDateContextMenu,
} from "../context-menu/CalendarContextMenu";
import { CALENDAR_CATEGORY_BADGES, CALENDAR_LABELS } from "../labels";
import {
  type CalendarRenderedOccurrence,
  formatCalendarDayLabel,
  listDatesInRange,
} from "../model/calendarViewModel";

function formatOccurrenceTime(entry: CalendarRenderedOccurrence): string {
  const { occurrence } = entry;
  if (occurrence.allDay || !occurrence.startTime) {
    return CALENDAR_LABELS.allDay;
  }
  return occurrence.endTime
    ? `${occurrence.startTime}–${occurrence.endTime}`
    : occurrence.startTime;
}

export function CalendarAgendaView(params: {
  readonly entriesByDay: ReadonlyMap<
    string,
    ReadonlyArray<CalendarRenderedOccurrence>
  >;
  readonly onDateContextMenu: CalendarDateContextMenuHandler;
  readonly onOpenEntry: (entry: CalendarRenderedOccurrence) => void;
  readonly rangeEnd: string;
  readonly rangeStart: string;
  readonly sourcesByLocalId: ReadonlyMap<string, CalendarSourceRow>;
  readonly todayIso: string;
}) {
  const {
    entriesByDay,
    onDateContextMenu,
    onOpenEntry,
    rangeEnd,
    rangeStart,
    sourcesByLocalId,
    todayIso,
  } = params;
  const longPress = useLongPress(true, { emulateRightClick: true });
  const daysWithItems = listDatesInRange(rangeStart, rangeEnd)
    .map((dateIso) => ({
      dateIso,
      entries: entriesByDay.get(dateIso) ?? [],
    }))
    .filter((group) => group.entries.length > 0);

  if (daysWithItems.length === 0) {
    return (
      <section aria-label="Agenda" className="calendar-agenda-empty">
        <p>{CALENDAR_LABELS.agendaEmpty}</p>
      </section>
    );
  }

  return (
    <section
      {...longPress}
      aria-label="Agenda"
      className="calendar-agenda"
      onContextMenu={(event) =>
        handleDelegatedCalendarDateContextMenu(event, onDateContextMenu)
      }
    >
      {daysWithItems.map((group) => (
        <section
          key={group.dateIso}
          className="calendar-agenda-day"
          data-date={group.dateIso}
        >
          <h3
            className={
              group.dateIso === todayIso
                ? "calendar-agenda-day-heading calendar-agenda-day-heading--today"
                : "calendar-agenda-day-heading"
            }
            data-context-menu="true"
          >
            {formatCalendarDayLabel(group.dateIso)}
            {group.dateIso === todayIso ? " · Today" : ""}
          </h3>
          <ul className="calendar-agenda-list">
            {group.entries.map((entry) => {
              const { item } = entry.occurrence;
              const source = sourcesByLocalId.get(item.localId);
              const badge =
                item.category === "event"
                  ? (source?.title ?? item.documentTitle)
                  : CALENDAR_CATEGORY_BADGES[item.category];
              return (
                <li
                  key={entry.occurrence.occurrenceKey}
                  className="calendar-agenda-item"
                >
                  <button
                    className="calendar-agenda-row"
                    onClick={() => onOpenEntry(entry)}
                    type="button"
                  >
                    <span
                      aria-hidden="true"
                      className="calendar-agenda-accent"
                      style={{ backgroundColor: entry.colorCssVar }}
                    />
                    <span className="calendar-agenda-time">
                      {formatOccurrenceTime(entry)}
                    </span>
                    <span className="calendar-agenda-main">
                      <strong>{item.title}</strong>
                      {item.location ? (
                        <span className="calendar-agenda-sub">
                          {item.location}
                        </span>
                      ) : null}
                    </span>
                    <span className="calendar-agenda-badge">{badge}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </section>
  );
}
