import { expect, test } from "bun:test";
import {
  field,
  isRecord,
  requireExactKeys,
  requireIsoDate,
  requireNonNegativeInt,
  requireNumber,
  requireRecord,
  requireString,
} from "./recordReaders";

test("a list, null and a plain value are not objects", () => {
  for (const value of [[], [{}], null, undefined, "x", 1]) {
    expect(isRecord(value)).toBe(false);
    expect(field(value, "length")).toBeUndefined();
    expect(() => requireRecord(value, "ledger.day")).toThrow(
      "Expected object at ledger.day",
    );
  }
  expect(requireRecord({ a: 1 }, "ledger")).toEqual({ a: 1 });
  expect(field({ a: 1 }, "a")).toBe(1);
  expect(field({ a: 1 }, "b")).toBeUndefined();
});

test("an object must hold the expected keys and no others", () => {
  const read = (value: unknown) => () =>
    requireExactKeys(value, ["a", "b"], "day");

  expect(read({ a: 1, b: undefined })()).toEqual({ a: 1, b: undefined });
  expect(read({ a: 1 })).toThrow("Missing key day.b");
  expect(read({ a: 1, b: 2, c: 3 })).toThrow("Unexpected key day.c");
  expect(read([])).toThrow("Expected object at day");
});

test("a text must be there and not be empty", () => {
  expect(requireString({ name: "x" }, "name", "day")).toBe("x");
  for (const name of ["", 1, null, undefined]) {
    expect(() => requireString({ name }, "name", "day")).toThrow(
      "Expected non-empty string at day.name",
    );
  }
});

test("a date is written as year, month and day", () => {
  expect(requireIsoDate({ date: "2026-12-28" }, "day")).toBe("2026-12-28");
  for (const date of ["2026-12-28T00:00:00Z", "28.12.2026", "2026-1-2"]) {
    expect(() => requireIsoDate({ date }, "day")).toThrow(
      `Invalid ISO date at day.date: ${date}`,
    );
  }
});

test("a number must be finite, and a count whole and not negative", () => {
  expect(requireNumber({ ms: -1.5 }, "ms", "day")).toBe(-1.5);
  for (const ms of [Number.NaN, Number.POSITIVE_INFINITY, "1", null]) {
    expect(() => requireNumber({ ms }, "ms", "day")).toThrow(
      "Expected finite number at day.ms",
    );
  }
  expect(requireNonNegativeInt(0, "day.files")).toBe(0);
  for (const count of [-1, 1.5, Number.NaN, "1", null]) {
    expect(() => requireNonNegativeInt(count, "day.files")).toThrow(
      "Expected non-negative integer at day.files",
    );
  }
});
