import { CalendarDateMathOp, CoreTodoDueStatus } from "@tearleads/core";
import {
  getRustDocumentProjectorClient,
  unwrapRustViewModelInvalidArgument,
} from "../../utils/rustViewModels";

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

const MIN_INT32 = -2_147_483_648;
const MAX_INT32 = 2_147_483_647;

function clampInt32(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(MIN_INT32, Math.min(MAX_INT32, Math.trunc(value)));
}

/** Advance or rewind an ISO calendar date (`YYYY-MM-DD`) by whole UTC days. */
export function addTodoDays(dateOnly: string, days: number): string {
  return getRustDocumentProjectorClient().calendarDateMath({
    dateIso: dateOnly,
    delta: clampInt32(days),
    endDateIso: "",
    op: CalendarDateMathOp.ADD_DAYS,
    weekStartsOn: 0,
  }).dateIso;
}

/**
 * The due date a recurring item moves to when completed, backed by
 * `tearleads-viewmodels`: the first occurrence on its schedule after today,
 * keeping the schedule's anchor.
 */
export function nextTodoOccurrence(
  dueDate: string,
  repeat: TodoRecurrence,
  today: string,
): string {
  return unwrapRustViewModelInvalidArgument(
    () =>
      getRustDocumentProjectorClient().computeTodoRecurrence({
        dueDate,
        repeat,
        todayIso: today,
      }).nextDueDate,
  );
}

export type TodoDueStatus = "none" | "overdue" | "today" | "upcoming";

export function todoDueStatus(dueDate: string, today: string): TodoDueStatus {
  const status = getRustDocumentProjectorClient().computeTodoRecurrence({
    dueDate,
    repeat: "",
    todayIso: today,
  }).dueStatus;
  switch (status) {
    case CoreTodoDueStatus.NONE:
      return "none";
    case CoreTodoDueStatus.OVERDUE:
      return "overdue";
    case CoreTodoDueStatus.TODAY:
      return "today";
    case CoreTodoDueStatus.UPCOMING:
      return "upcoming";
    default:
      throw new Error(
        `@tearleads/core returned unexpected TodoDueStatus: ${String(status)}`,
      );
  }
}
