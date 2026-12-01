import type { CalendarSourceRow } from "@tearleads/client-sdk";
import { useLongPress } from "@tearleads/windowing";
import { memo, useMemo } from "react";
import {
  type CalendarDateContextMenuHandler,
  handleDelegatedCalendarDateContextMenu,
} from "../context-menu/CalendarContextMenu";
import {
  type CalendarAgendaInfiniteBinding,
  useCalendarAgendaScroll,
} from "../hooks/useCalendarAgendaScroll";
import { CALENDAR_CATEGORY_BADGES, CALENDAR_LABELS } from "../labels";
import {
  buildCalendarAgendaDays,
  type CalendarAgendaDayGroup,
} from "../model/calendarAgendaModel";
import {
  type CalendarRenderedOccurrence,
  formatCalendarDayLabel,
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

const CalendarAgendaDaySection = memo(
  function CalendarAgendaDaySection(params: {
    readonly group: CalendarAgendaDayGroup;
    readonly onOpenEntry: (entry: CalendarRenderedOccurrence) => void;
    readonly sourcesByLocalId: ReadonlyMap<string, CalendarSourceRow>;
  }) {
    const { group, onOpenEntry, sourcesByLocalId } = params;

    return (
      <section className="calendar-agenda-day" data-agenda-day={group.dateIso}>
        <h3
          className={
            group.isToday
              ? "calendar-agenda-day-heading calendar-agenda-day-heading--today"
              : "calendar-agenda-day-heading"
          }
          data-context-menu="true"
          data-date={group.dateIso}
        >
          {formatCalendarDayLabel(group.dateIso)}
          {group.isToday ? " · Today" : ""}
        </h3>
        {group.entries.length === 0 ? (
          <p className="calendar-agenda-day-empty">
            {CALENDAR_LABELS.agendaTodayEmpty}
          </p>
        ) : (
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
        )}
      </section>
    );
  },
);

export function CalendarAgendaView(params: {
  readonly entriesByDay: ReadonlyMap<
    string,
    ReadonlyArray<CalendarRenderedOccurrence>
  >;
  readonly infinite?: CalendarAgendaInfiniteBinding | undefined;
  readonly onDateContextMenu: CalendarDateContextMenuHandler;
  readonly onOpenEntry: (entry: CalendarRenderedOccurrence) => void;
  readonly rangeEnd: string;
  readonly rangeStart: string;
  readonly sourcesByLocalId: ReadonlyMap<string, CalendarSourceRow>;
  readonly todayIso: string;
}) {
  const {
    entriesByDay,
    infinite,
    onDateContextMenu,
    onOpenEntry,
    rangeEnd,
    rangeStart,
    sourcesByLocalId,
    todayIso,
  } = params;
  const longPress = useLongPress(true, { emulateRightClick: true });
  const standaloneDays = useMemo(
    () =>
      infinite
        ? null
        : buildCalendarAgendaDays({
            entriesByDay,
            rangeEnd,
            rangeStart,
            todayIso,
          }),
    [entriesByDay, infinite, rangeEnd, rangeStart, todayIso],
  );
  const agendaDays = infinite ? infinite.days : (standaloneDays ?? []);
  const { bottomRunwayPx, daysRef, frameRef, onScroll, onWheel, topRunwayPx } =
    useCalendarAgendaScroll({
      agendaDays,
      infinite,
    });

  return (
    <section
      {...longPress}
      aria-label="Agenda"
      className="calendar-agenda"
      onContextMenu={(event) =>
        handleDelegatedCalendarDateContextMenu(event, onDateContextMenu)
      }
      onScroll={onScroll}
      onWheel={onWheel}
      ref={frameRef}
    >
      {topRunwayPx > 0 ? (
        <div
          aria-hidden="true"
          className="calendar-agenda-runway"
          style={{ height: topRunwayPx }}
        />
      ) : null}
      <div className="calendar-agenda-days" ref={daysRef}>
        {agendaDays.length === 0 ? (
          <p className="calendar-agenda-empty">{CALENDAR_LABELS.agendaEmpty}</p>
        ) : (
          agendaDays.map((group) => (
            <CalendarAgendaDaySection
              key={group.dateIso}
              group={group}
              onOpenEntry={onOpenEntry}
              sourcesByLocalId={sourcesByLocalId}
            />
          ))
        )}
      </div>
      {bottomRunwayPx > 0 ? (
        <div
          aria-hidden="true"
          className="calendar-agenda-runway"
          style={{ height: bottomRunwayPx }}
        />
      ) : null}
    </section>
  );
}
