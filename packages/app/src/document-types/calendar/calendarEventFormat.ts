import type { CalendarEventRecord } from "./calendarEventFields";
import { addDaysIso, expandCalendarOccurrences } from "./calendarRecurrence";

function formatEventTimePart(event: CalendarEventRecord): string {
  if (event.allDay) return "All day";
  if (event.endTime) return `${event.startTime}–${event.endTime}`;
  return event.startTime;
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
    addDaysIso(today, 366),
    event.id,
    1,
  )[0];
  return next ? `${base} · Next ${next.occurrenceDate}` : base;
}
