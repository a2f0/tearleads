import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { compareCanonicalStrings } from "./canonicalOrdering";

function codeUnitCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

describe("canonical string ordering", () => {
  test("orders strings by UTF-16 code unit on edge strings", () => {
    const samples = [
      "",
      "0",
      "1",
      "10",
      "2",
      "9",
      "99999999999999999999",
      "A",
      "Z",
      "_",
      "a",
      "z",
      "é",
      "e\u0301",
      "\uD83D\uDE00",
      "\uFFFD",
    ];
    for (const left of samples) {
      for (const right of samples) {
        expect(compareCanonicalStrings(left, right)).toBe(
          codeUnitCompare(left, right),
        );
      }
    }
    expect(["10", "2", "1", "100", "9"].sort(compareCanonicalStrings)).toEqual([
      "1",
      "10",
      "100",
      "2",
      "9",
    ]);
  });

  test("agrees with JS code-unit order across arbitrary strings", async () => {
    await fc.assert(
      fc.property(fc.string(), fc.string(), (left, right) => {
        expect(compareCanonicalStrings(left, right)).toBe(
          codeUnitCompare(left, right),
        );
      }),
    );
  });
});
