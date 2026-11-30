import { isValidDateOnly } from "../shared/documentFieldUtils";

export const TODO_REPEAT_OPTIONS = [
  { label: "Does not repeat", value: "" },
  { label: "Daily", value: "daily" },
  { label: "Weekdays", value: "weekdays" },
  { label: "Weekly", value: "weekly" },
  { label: "Monthly", value: "monthly" },
  { label: "Yearly", value: "yearly" },
] as const;

export type TodoRepeat = (typeof TODO_REPEAT_OPTIONS)[number]["value"];
export type TodoRecurrence = Exclude<TodoRepeat, "">;

const REPEAT_VALUES: ReadonlySet<string> = new Set(
  TODO_REPEAT_OPTIONS.map((option) => option.value),
);

export function isTodoRepeat(value: string): value is TodoRepeat {
  return REPEAT_VALUES.has(value);
}

export function todoRepeatLabel(repeat: TodoRepeat): string {
  return (
    TODO_REPEAT_OPTIONS.find((option) => option.value === repeat)?.label ?? ""
  );
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

/** The viewer's local calendar date, YYYY-MM-DD. */
export function localDateOnly(now: Date): string {
  return `${pad(now.getFullYear(), 4)}-${pad(now.getMonth() + 1, 2)}-${pad(now.getDate(), 2)}`;
}

// Calendar arithmetic runs on UTC midnights so a daylight-saving change can
// never shift a date-only value by a day.
function toUtcDate(dateOnly: string): Date {
  return new Date(
    Date.UTC(
      Number(dateOnly.slice(0, 4)),
      Number(dateOnly.slice(5, 7)) - 1,
      Number(dateOnly.slice(8, 10)),
    ),
  );
}

function fromUtcDate(date: Date): string {
  return `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1, 2)}-${pad(date.getUTCDate(), 2)}`;
}

/** Advance or rewind an ISO calendar date (`YYYY-MM-DD`) by whole UTC days. */
export function addTodoDays(dateOnly: string, days: number): string {
  const date = toUtcDate(dateOnly);
  date.setUTCDate(date.getUTCDate() + days);
  return fromUtcDate(date);
}

// The same day of a later month, clamped to that month's last day: a monthly
// item due on the 31st falls on the 30th in April. The clamp carries forward,
// since the stored due date is the only anchor the item keeps.
function addMonths(dateOnly: string, months: number): string {
  const date = toUtcDate(dateOnly);
  const day = date.getUTCDate();
  const target = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1),
  );
  const lastDay = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return fromUtcDate(target);
}

function isWeekend(dateOnly: string): boolean {
  const weekday = toUtcDate(dateOnly).getUTCDay();
  return weekday === 0 || weekday === 6;
}

function advance(dateOnly: string, repeat: TodoRecurrence): string {
  switch (repeat) {
    case "daily":
      return addTodoDays(dateOnly, 1);
    case "weekdays": {
      let next = addTodoDays(dateOnly, 1);
      while (isWeekend(next)) next = addTodoDays(next, 1);
      return next;
    }
    case "weekly":
      return addTodoDays(dateOnly, 7);
    case "monthly":
      return addMonths(dateOnly, 1);
    case "yearly":
      return addMonths(dateOnly, 12);
    default: {
      const unreachable: never = repeat;
      throw new Error(`Unknown repeat ${String(unreachable)}`);
    }
  }
}

// Bounds the catch-up walk for an item left overdue for decades; past it the
// next occurrence counts from today instead of the stored anchor.
const MAX_CATCH_UP_STEPS = 5000;

/**
 * The due date a recurring item moves to when completed: the first occurrence
 * on its schedule after today, keeping the schedule's anchor (a weekly item
 * due Mondays stays on Mondays however late it is completed). Without a valid
 * due date the schedule starts from today.
 */
export function nextTodoOccurrence(
  dueDate: string,
  repeat: TodoRecurrence,
  today: string,
): string {
  let next = advance(isValidDateOnly(dueDate) ? dueDate : today, repeat);
  for (let step = 0; next <= today; step += 1) {
    if (step >= MAX_CATCH_UP_STEPS) {
      return advance(today, repeat);
    }
    next = advance(next, repeat);
  }
  return next;
}

export type TodoDueStatus = "none" | "overdue" | "today" | "upcoming";

export function todoDueStatus(dueDate: string, today: string): TodoDueStatus {
  if (!isValidDateOnly(dueDate)) return "none";
  if (dueDate < today) return "overdue";
  return dueDate === today ? "today" : "upcoming";
}
