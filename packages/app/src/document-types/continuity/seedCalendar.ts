import { isValidIsoCalendarDate } from "@tearleads/client-sdk";
import { calendarEventDraftToRowFields } from "../calendar/calendarEventFields";
import {
  addDaysIso,
  addMonthsAnchoredIso,
  localTodayIso,
  startOfMonthIso,
} from "../calendar/calendarRecurrence";
import type { SeedDocument } from "./seedDocuments";
import type {
  SeedCalendar,
  SeedCalendarDateSpec,
  SeedCalendarEvent,
} from "./seedTypes";

export interface SeedCalendarDateOptions {
  /** Override the clock used when resolving relative calendar dates. */
  readonly now?: Date | undefined;
  /** Explicit YYYY-MM-DD anchor date; overrides `now` and `timeZone`. */
  readonly referenceDate?: string | undefined;
}

function formatDateInTimeZone(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    day: "2-digit",
    month: "2-digit",
    timeZone,
    year: "numeric",
  }).formatToParts(now);
  const year = parts.find((part) => part.type === "year")?.value ?? "";
  const month = parts.find((part) => part.type === "month")?.value ?? "";
  const day = parts.find((part) => part.type === "day")?.value ?? "";
  const iso = `${year}-${month}-${day}`;
  return isValidIsoCalendarDate(iso) ? iso : localTodayIso(now);
}

function resolveReferenceDate(
  timeZone: string,
  options?: SeedCalendarDateOptions,
): string {
  if (options?.referenceDate !== undefined) {
    if (!isValidIsoCalendarDate(options.referenceDate)) {
      throw new Error(
        `Invalid calendar seed referenceDate: ${options.referenceDate}`,
      );
    }
    return options.referenceDate;
  }
  return formatDateInTimeZone(options?.now ?? new Date(), timeZone);
}

function utcWeekday(dateIso: string): number {
  const date = new Date(0);
  date.setUTCFullYear(
    Number(dateIso.slice(0, 4)),
    Number(dateIso.slice(5, 7)) - 1,
    Number(dateIso.slice(8, 10)),
  );
  return date.getUTCDay();
}

export function resolveSeedCalendarDate(
  spec: SeedCalendarDateSpec,
  referenceDate: string,
): string {
  switch (spec.kind) {
    case "offsetDays":
      return addDaysIso(referenceDate, spec.days);
    case "monthDay": {
      const anchor = `${referenceDate.slice(0, 7)}-${String(spec.day).padStart(2, "0")}`;
      return addMonthsAnchoredIso(anchor, spec.monthOffset ?? 0);
    }
    case "firstWeekdayOfMonth": {
      const monthFirst = addMonthsAnchoredIso(
        startOfMonthIso(referenceDate),
        spec.monthOffset ?? 0,
      );
      const delta = (spec.weekday - utcWeekday(monthFirst) + 7) % 7;
      return addDaysIso(monthFirst, delta);
    }
  }
}

function resolveSeedCalendarEventRow(
  event: SeedCalendarEvent,
  referenceDate: string,
  calendarTimeZone: string,
): Record<string, string> {
  const startDate = resolveSeedCalendarDate(event.start, referenceDate);
  const durationDays = event.durationDays ?? 0;
  const endDate =
    durationDays > 0 ? addDaysIso(startDate, durationDays) : startDate;
  const allDay = event.allDay ?? !event.startTime;
  return calendarEventDraftToRowFields({
    allDay,
    endDate,
    endTime: allDay ? "" : (event.endTime ?? ""),
    exdates: [],
    location: event.location ?? "",
    notes: event.notes ?? "",
    repeat: event.repeat ?? "",
    repeatInterval: event.repeat ? (event.repeatInterval ?? 1) : 1,
    repeatUntil: "",
    startDate,
    startTime: allDay ? "" : (event.startTime ?? ""),
    timeZone: calendarTimeZone,
    title: event.title,
  });
}

/** Resolve a declarative Continuity calendar into a concrete calendar document. */
export function resolveSeedCalendarDocument(
  calendar: SeedCalendar,
  key: string,
  options?: SeedCalendarDateOptions,
): SeedDocument {
  const referenceDate = resolveReferenceDate(calendar.timeZone, options);
  const fields = {
    calendarName: calendar.name,
    color: calendar.color,
    description: calendar.description ?? "",
    timeZone: calendar.timeZone,
  };
  return {
    attachments: [],
    fields,
    key,
    kind: "calendar",
    relativeDates: {
      rowKeys: ["startDate", "endDate"],
      seedTagBasis: {
        events: calendar.events,
        fields,
        key,
        kind: "calendar",
      },
    },
    rows: calendar.events.map((event) =>
      resolveSeedCalendarEventRow(event, referenceDate, calendar.timeZone),
    ),
  };
}
