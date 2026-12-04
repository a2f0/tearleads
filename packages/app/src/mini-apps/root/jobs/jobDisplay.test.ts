import { expect, test } from "bun:test";
import { formatJobCounts, formatJobDuration } from "./jobDisplay";

test.each([
  [null, "Not finished"],
  [850, "850 ms"],
  [12_345, "12.3 s"],
  [245_000, "4 min 05 s"],
  [119_600, "2 min 00 s"],
  [59_949, "59.9 s"],
  [59_950, "1 min 00 s"],
])("a duration of %p reads %s", (durationMs, text) => {
  expect(formatJobDuration(durationMs)).toBe(text);
});

test("counts read as key and value pairs", () => {
  expect(formatJobCounts({})).toBe("None");
  expect(formatJobCounts({ examined: 3, "stages.failed": 0 })).toBe(
    "examined 3 · stages.failed 0",
  );
});
