import type { CalendarEventRecord } from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import {
  addDaysIso,
  expandCalendarOccurrences,
} from "@tearleads/app-domain/document-types/calendar/calendarRecurrence";

function formatEventTimePart(event: CalendarEventRecord): string {
  if (event.allDay) return "All day";
  if (event.endTime) return `${event.startTime}–${event.endTime}`;
  return event.startTime;
}

function nextOccurrenceLookaheadDays(event: CalendarEventRecord): number {
  const interval = Math.max(1, Math.floor(event.repeatInterval));
  switch (event.repeat) {
    case "yearly":
      return Math.max(366, interval * 366 + 4);
    case "monthly":
      return Math.max(366, interval * 32 + 4);
    case "weekly":
      return Math.max(366, interval * 7 + 4);
    case "weekdays":
      return Math.max(366, Math.ceil((interval * 7) / 5) + 7);
    case "daily":
      return Math.max(366, interval + 4);
    default:
      return 366;
  }
}

export function formatCalendarEventSchedule(
  event: CalendarEventRecord,
  today: string,
): string {
  const datePart =
    event.endDate && event.endDate !== event.startDate
      ? `${event.startDate} – ${event.endDate}`
      : event.startDate;
  const timePart = formatEventTimePart(event);
  const base = timePart ? `${datePart} · ${timePart}` : datePart;
  if (event.repeat === "" || event.startDate >= today) {
    return base;
  }
  const next = expandCalendarOccurrences(
    {
      ...event,
      endTime: event.endTime || null,
      repeatUntil: event.repeatUntil || null,
      startTime: event.startTime || null,
    },
    today,
    addDaysIso(today, nextOccurrenceLookaheadDays(event)),
    event.id,
    1,
  )[0];
  return next ? `${base} · Next ${next.occurrenceDate}` : base;
}
