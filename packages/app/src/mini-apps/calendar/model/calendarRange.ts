import {
  addDaysIso,
  diffDaysIso,
  MAX_CALENDAR_ISO_DATE,
  MIN_CALENDAR_ISO_DATE,
} from "@tearleads/app-domain/document-types/calendar/calendarRecurrence";

export { MAX_CALENDAR_ISO_DATE, MIN_CALENDAR_ISO_DATE };

export interface CalendarVisibleRange {
  readonly rangeEnd: string;
  readonly rangeStart: string;
}

export const ALL_CALENDAR_DATES_RANGE: CalendarVisibleRange = {
  rangeEnd: MAX_CALENDAR_ISO_DATE,
  rangeStart: MIN_CALENDAR_ISO_DATE,
};

export function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function clampIsoDate(dateIso: string): string {
  if (dateIso.startsWith("-") || dateIso < MIN_CALENDAR_ISO_DATE) {
    return MIN_CALENDAR_ISO_DATE;
  }
  if (dateIso.length > 10 || dateIso > MAX_CALENDAR_ISO_DATE) {
    return MAX_CALENDAR_ISO_DATE;
  }
  return dateIso;
}

export function addDaysClampedIso(dateIso: string, days: number): string {
  if (days < 0 && dateIso <= MIN_CALENDAR_ISO_DATE) {
    return MIN_CALENDAR_ISO_DATE;
  }
  if (days > 0 && dateIso >= MAX_CALENDAR_ISO_DATE) {
    return MAX_CALENDAR_ISO_DATE;
  }
  const minDelta = diffDaysIso(dateIso, MIN_CALENDAR_ISO_DATE);
  if (days <= minDelta) return MIN_CALENDAR_ISO_DATE;
  const maxDelta = diffDaysIso(dateIso, MAX_CALENDAR_ISO_DATE);
  if (days >= maxDelta) return MAX_CALENDAR_ISO_DATE;
  return clampIsoDate(addDaysIso(dateIso, days));
}
