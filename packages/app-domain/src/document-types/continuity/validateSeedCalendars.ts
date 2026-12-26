import {
  isDocumentCalendarRecurrence,
  isValidCalendarClockTime,
} from "@tearleads/client-sdk";
import { isCalendarColorId } from "../calendar/calendarColors";
import { isValidIanaTimeZone } from "../calendar/calendarDocumentDefinition";
import {
  distinct,
  nonEmptyString,
  optionalArray,
  record,
} from "./seedSpecValues";

function validMonthOffset(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "number" &&
      Number.isInteger(value) &&
      value >= -12 &&
      value <= 12)
  );
}

function validDateSpec(value: unknown): boolean {
  if (!record(value)) return false;
  const { day, days, kind, monthOffset, weekday } = value;
  switch (kind) {
    case "offsetDays":
      return (
        typeof days === "number" &&
        Number.isInteger(days) &&
        days >= -365 &&
        days <= 365
      );
    case "monthDay":
      return (
        typeof day === "number" &&
        Number.isInteger(day) &&
        day >= 1 &&
        day <= 28 &&
        validMonthOffset(monthOffset)
      );
    case "firstWeekdayOfMonth":
      return (
        typeof weekday === "number" &&
        Number.isInteger(weekday) &&
        weekday >= 0 &&
        weekday <= 6 &&
        validMonthOffset(monthOffset)
      );
    default:
      return false;
  }
}

function validEventTiming(
  event: Record<string, unknown>,
  durationDays: number,
): boolean {
  const { allDay: rawAllDay, endTime, startTime } = event;
  if (rawAllDay !== undefined && typeof rawAllDay !== "boolean") return false;
  const allDay = rawAllDay ?? startTime === undefined;
  if (allDay) return startTime === undefined && endTime === undefined;
  if (typeof startTime !== "string" || !isValidCalendarClockTime(startTime)) {
    return false;
  }
  if (
    endTime !== undefined &&
    (typeof endTime !== "string" || !isValidCalendarClockTime(endTime))
  ) {
    return false;
  }
  if (
    durationDays === 0 &&
    typeof endTime === "string" &&
    endTime < startTime
  ) {
    return false;
  }
  return true;
}

function validEventRepeat(event: Record<string, unknown>): boolean {
  const { exdates, repeat, repeatInterval, repeatUntil } = event;
  if (
    repeat !== undefined &&
    (typeof repeat !== "string" ||
      repeat.length === 0 ||
      !isDocumentCalendarRecurrence(repeat))
  ) {
    return false;
  }
  if (
    repeatInterval !== undefined &&
    (repeat === undefined ||
      typeof repeatInterval !== "number" ||
      !Number.isInteger(repeatInterval) ||
      repeatInterval < 1 ||
      repeatInterval > 999)
  ) {
    return false;
  }
  if (
    exdates !== undefined &&
    (repeat === undefined ||
      !Array.isArray(exdates) ||
      exdates.length === 0 ||
      !exdates.every(validDateSpec))
  ) {
    return false;
  }
  if (
    repeatUntil !== undefined &&
    (repeat === undefined || !validDateSpec(repeatUntil))
  ) {
    return false;
  }
  return true;
}

function validEvent(value: unknown): boolean {
  if (!record(value)) return false;
  const { durationDays: rawDuration, location, notes, start, title } = value;
  if (!nonEmptyString(title) || !validDateSpec(start)) return false;
  if (
    rawDuration !== undefined &&
    (typeof rawDuration !== "number" ||
      !Number.isInteger(rawDuration) ||
      rawDuration < 0 ||
      rawDuration > 31)
  ) {
    return false;
  }
  if (location !== undefined && typeof location !== "string") return false;
  if (notes !== undefined && typeof notes !== "string") return false;
  return validEventTiming(value, rawDuration ?? 0) && validEventRepeat(value);
}

export function validSeedCalendars(
  calendars: unknown,
  authors: ReadonlySet<unknown> = new Set(),
): boolean {
  return (
    optionalArray(calendars, (calendar) => {
      if (!record(calendar)) return false;
      const { additions, color, description, events, name, timeZone } =
        calendar;
      const additionsOk = optionalArray(additions, (addition) => {
        if (!record(addition)) return false;
        const { author, events: addedEvents } = addition;
        return (
          authors.has(author) &&
          Array.isArray(addedEvents) &&
          addedEvents.length > 0 &&
          addedEvents.every(validEvent)
        );
      });
      return (
        nonEmptyString(name) &&
        (description === undefined || typeof description === "string") &&
        typeof color === "string" &&
        isCalendarColorId(color) &&
        nonEmptyString(timeZone) &&
        isValidIanaTimeZone(timeZone) &&
        Array.isArray(events) &&
        events.length > 0 &&
        events.every(validEvent) &&
        additionsOk
      );
    }) &&
    (!Array.isArray(calendars) ||
      distinct(calendars.map(({ name }: { name?: unknown }) => name)))
  );
}
