import { describe, expect, test } from "bun:test";
import {
  readRowNonEmptyString,
  readRowNumber,
  readRowString,
} from "./sqlRowReaders";

const row: Readonly<Record<string, unknown>> = {
  empty: "",
  infinite: Number.POSITIVE_INFINITY,
  nan: Number.NaN,
  nil: null,
  number: 42,
  numericText: "7",
  text: "hello",
};

describe("sqlRowReaders", () => {
  test("readRowString keeps strings, including empty ones, and reads others as empty", () => {
    expect(readRowString(row, "text")).toBe("hello");
    expect(readRowString(row, "empty")).toBe("");
    expect(readRowString(row, "number")).toBe("");
    expect(readRowString(row, "nil")).toBe("");
    expect(readRowString(row, "missing")).toBe("");
    expect(readRowString(undefined, "text")).toBe("");
  });

  test("readRowNonEmptyString reads empty strings and non-strings as null", () => {
    expect(readRowNonEmptyString(row, "text")).toBe("hello");
    expect(readRowNonEmptyString(row, "empty")).toBeNull();
    expect(readRowNonEmptyString(row, "number")).toBeNull();
    expect(readRowNonEmptyString(row, "nil")).toBeNull();
    expect(readRowNonEmptyString(row, "missing")).toBeNull();
    expect(readRowNonEmptyString(undefined, "text")).toBeNull();
  });

  test("readRowNumber keeps finite numbers and reads everything else as zero", () => {
    expect(readRowNumber(row, "number")).toBe(42);
    expect(readRowNumber(row, "numericText")).toBe(0);
    expect(readRowNumber(row, "nan")).toBe(0);
    expect(readRowNumber(row, "infinite")).toBe(0);
    expect(readRowNumber(row, "nil")).toBe(0);
    expect(readRowNumber(row, "missing")).toBe(0);
    expect(readRowNumber(undefined, "number")).toBe(0);
  });
});
