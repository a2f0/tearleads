import { describe, expect, test } from "bun:test";
import {
  describeCron,
  nextCronTime,
  parseCron,
  previousCronTime,
} from "./cron";

const at = (iso: string) => new Date(iso);

describe("cron", () => {
  test.each([
    [
      "* * * * *",
      "2026-12-04T12:03:30Z",
      "2026-12-04T12:04:00Z",
      "2026-12-04T12:03:00Z",
    ],
    [
      "0 * * * *",
      "2026-12-04T12:03:30Z",
      "2026-12-04T13:00:00Z",
      "2026-12-04T12:00:00Z",
    ],
    [
      "*/15 * * * *",
      "2026-12-04T12:15:00Z",
      "2026-12-04T12:30:00Z",
      "2026-12-04T12:15:00Z",
    ],
    [
      "30 3 * * *",
      "2026-12-04T12:00:00Z",
      "2026-12-05T03:30:00Z",
      "2026-12-04T03:30:00Z",
    ],
    [
      "0 0 1 * *",
      "2026-12-04T00:00:00Z",
      "2027-01-01T00:00:00Z",
      "2026-12-01T00:00:00Z",
    ],
    // Friday the 4th: Sunday-only, then Sunday written as 7.
    [
      "0 9 * * 0",
      "2026-12-04T12:00:00Z",
      "2026-12-06T09:00:00Z",
      "2026-11-29T09:00:00Z",
    ],
    [
      "0 9 * * 7",
      "2026-12-04T12:00:00Z",
      "2026-12-06T09:00:00Z",
      "2026-11-29T09:00:00Z",
    ],
    // Both day fields restricted: either may match (the 15th, or a Monday).
    [
      "0 0 15 * 1",
      "2026-12-04T12:00:00Z",
      "2026-12-07T00:00:00Z",
      "2026-11-30T00:00:00Z",
    ],
    [
      "0 12 * 1-3,6 1-5",
      "2026-12-04T12:00:00Z",
      "2027-01-01T12:00:00Z",
      "2026-06-30T12:00:00Z",
    ],
  ])("%s from %s", (expression, from, next, previous) => {
    const schedule = parseCron(expression);
    expect(nextCronTime(schedule, at(from))?.toISOString()).toBe(
      at(next).toISOString(),
    );
    expect(previousCronTime(schedule, at(from))?.toISOString()).toBe(
      at(previous).toISOString(),
    );
  });

  test("a schedule that never fires has no next or previous time", () => {
    const schedule = parseCron("0 0 31 2 *");
    expect(nextCronTime(schedule, at("2026-12-04T00:00:00Z"))).toBeNull();
    expect(previousCronTime(schedule, at("2026-12-04T00:00:00Z"))).toBeNull();
  });

  test.each([
    ["* * * *", "five fields"],
    ["60 * * * *", "outside 0-59"],
    ["0 * * * MON", "Unsupported cron value"],
    ["0 * L * *", "Unsupported cron value"],
    ["5-1 * * * *", "Empty cron range"],
    ["*/5/2 * * * *", "Unsupported cron value"],
    ["1-5-10 * * * *", "Unsupported cron value"],
    ["0 0 */2 * *", "Unsupported cron value in a day field"],
    ["0 0 * * 1/2", "Unsupported cron value in a day field"],
  ])("refuses %s", (expression, message) => {
    expect(() => parseCron(expression)).toThrow(message);
  });

  test.each([
    ["* * * * *", "Every minute"],
    ["*/5 * * * *", "Every 5 minutes"],
    ["0 * * * *", "Every hour, on the hour"],
    ["17 * * * *", "Every hour at minute 17"],
    ["5 3 * * *", "Every day at 03:05 UTC"],
    ["0 9 * * 1", "Cron 0 9 * * 1 (UTC)"],
    ["0,30 * * * *", "Cron 0,30 * * * * (UTC)"],
  ])("describes %s", (expression, description) => {
    expect(describeCron(parseCron(expression))).toBe(description);
  });
});
