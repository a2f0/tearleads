import { expect, test } from "bun:test";
import {
  localDateOnly,
  nextTodoOccurrence,
  todoDueStatus,
} from "./todoRecurrence";

test("the next occurrence follows each schedule from its due date", () => {
  expect(nextTodoOccurrence("2026-11-28", "daily", "2026-11-28")).toBe(
    "2026-11-29",
  );
  expect(nextTodoOccurrence("2026-11-30", "weekly", "2026-11-30")).toBe(
    "2026-12-07",
  );
  expect(nextTodoOccurrence("2026-12-31", "yearly", "2026-12-31")).toBe(
    "2027-12-31",
  );
});

test("weekdays skip the weekend", () => {
  // 2026-11-27 is a Friday.
  expect(nextTodoOccurrence("2026-11-27", "weekdays", "2026-11-27")).toBe(
    "2026-11-30",
  );
});

test("a monthly item on the 31st clamps to shorter months", () => {
  expect(nextTodoOccurrence("2027-01-31", "monthly", "2027-01-31")).toBe(
    "2027-02-28",
  );
  expect(nextTodoOccurrence("2028-01-31", "monthly", "2028-01-31")).toBe(
    "2028-02-29",
  );
  expect(nextTodoOccurrence("2028-02-29", "yearly", "2028-02-29")).toBe(
    "2029-02-28",
  );
});

test("a late completion keeps the schedule's anchor and lands after today", () => {
  // Due Monday 2026-11-23, completed Wednesday 2026-12-02: next Monday.
  expect(nextTodoOccurrence("2026-11-23", "weekly", "2026-12-02")).toBe(
    "2026-12-07",
  );
  // Completed early, the next occurrence is simply the next on schedule.
  expect(nextTodoOccurrence("2026-12-10", "daily", "2026-12-01")).toBe(
    "2026-12-11",
  );
});

test("without a valid due date the schedule starts from today", () => {
  expect(nextTodoOccurrence("", "daily", "2026-11-29")).toBe("2026-11-30");
  expect(nextTodoOccurrence("2026-02-30", "weekly", "2026-11-29")).toBe(
    "2026-12-06",
  );
});

test("an item overdue for decades still advances past today", () => {
  expect(nextTodoOccurrence("1990-01-01", "daily", "2026-11-29")).toBe(
    "2026-11-30",
  );
});

test("due status compares calendar dates", () => {
  expect(todoDueStatus("", "2026-11-29")).toBe("none");
  expect(todoDueStatus("2026-11-28", "2026-11-29")).toBe("overdue");
  expect(todoDueStatus("2026-11-29", "2026-11-29")).toBe("today");
  expect(todoDueStatus("2026-11-30", "2026-11-29")).toBe("upcoming");
  expect(todoDueStatus("not a date", "2026-11-29")).toBe("none");
});

test("the local date is the viewer's calendar day", () => {
  expect(localDateOnly(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
});
