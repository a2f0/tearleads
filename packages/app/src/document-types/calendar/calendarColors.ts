import type { DocumentCalendarCategory } from "@tearleads/client-sdk";

export interface CalendarColorOption {
  readonly cssVar: string;
  readonly id: CalendarColorId;
  readonly label: string;
}

export const CALENDAR_COLORS = [
  { cssVar: "var(--calendar-color-blue)", id: "blue", label: "Blue" },
  { cssVar: "var(--calendar-color-green)", id: "green", label: "Green" },
  { cssVar: "var(--calendar-color-amber)", id: "amber", label: "Amber" },
  { cssVar: "var(--calendar-color-red)", id: "red", label: "Red" },
  { cssVar: "var(--calendar-color-purple)", id: "purple", label: "Purple" },
  { cssVar: "var(--calendar-color-teal)", id: "teal", label: "Teal" },
  { cssVar: "var(--calendar-color-pink)", id: "pink", label: "Pink" },
  { cssVar: "var(--calendar-color-slate)", id: "slate", label: "Slate" },
] as const;

export type CalendarColorId = (typeof CALENDAR_COLORS)[number]["id"];

const DEFAULT_CALENDAR_COLOR: CalendarColorId = "blue";

const CALENDAR_COLOR_MAP: ReadonlyMap<string, CalendarColorOption> = new Map(
  CALENDAR_COLORS.map((option) => [option.id, option]),
);

export function isCalendarColorId(value: string): value is CalendarColorId {
  return CALENDAR_COLOR_MAP.has(value);
}

export function resolveCalendarColorId(
  value: string | null | undefined,
): CalendarColorId {
  const trimmed = value?.trim() ?? "";
  return isCalendarColorId(trimmed) ? trimmed : DEFAULT_CALENDAR_COLOR;
}

export function resolveCalendarColorCssVar(
  value: string | null | undefined,
): string {
  return (
    CALENDAR_COLOR_MAP.get(resolveCalendarColorId(value))?.cssVar ??
    "var(--calendar-color-blue)"
  );
}

export function resolveCalendarItemColorCssVar(input: {
  readonly calendarColor: string | null | undefined;
  readonly category: DocumentCalendarCategory;
}): string {
  switch (input.category) {
    case "expiration":
      return "var(--calendar-overlay-expiration)";
    case "birthday":
      return "var(--calendar-overlay-birthday)";
    case "todo_due":
      return "var(--calendar-overlay-todo-due)";
    case "event":
      return resolveCalendarColorCssVar(input.calendarColor);
  }
}
