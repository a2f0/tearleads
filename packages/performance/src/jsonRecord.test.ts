import { expect, test } from "bun:test";
import { isRecord, jsonRecord } from "./jsonRecord";

test("only an object is a record, and anything else reads as an empty one", () => {
  const record = { a: 1 };
  expect(isRecord(record)).toBe(true);
  expect(jsonRecord(record)).toBe(record);
  for (const value of [[], [record], null, undefined, "x", 1]) {
    expect(isRecord(value)).toBe(false);
    expect(jsonRecord(value)).toEqual({});
  }
});
