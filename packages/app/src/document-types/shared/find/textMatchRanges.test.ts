import { expect, test } from "bun:test";
import {
  extractInlineSelectionQuery,
  findTextMatches,
  pickPreservedMatchIndex,
  splitTextWithMatches,
} from "./textMatchRanges";

test("finds non-overlapping case-insensitive matches by default", () => {
  const result = findTextMatches("Alpha beta ALPHA alpha", "alpha");
  expect(result).toEqual({
    matches: [
      { end: 5, start: 0 },
      { end: 16, start: 11 },
      { end: 22, start: 17 },
    ],
    truncated: false,
  });
});

test("respects matchCase when requested", () => {
  const result = findTextMatches("Alpha beta ALPHA alpha", "ALPHA", {
    matchCase: true,
  });
  expect(result).toEqual({
    matches: [{ end: 16, start: 11 }],
    truncated: false,
  });
});

test("uses non-overlapping forward scanning", () => {
  const result = findTextMatches("aaaaa", "aa");
  expect(result.matches).toEqual([
    { end: 2, start: 0 },
    { end: 4, start: 2 },
  ]);
});

test("maps exact original offsets when Unicode case-folding changes length", () => {
  // Turkish capital dotted I (\u0130) lowercases to "i\u0307" (length 2).
  const text = "prefix \u0130stanbul suffix";
  const result = findTextMatches(text, "suffix");
  expect(result.matches).toEqual([
    { end: text.length, start: text.indexOf("suffix") },
  ]);
  const [match] = result.matches;
  expect(text.slice(match?.start, match?.end)).toBe("suffix");

  const dotted = findTextMatches(text, "\u0130stanbul");
  expect(dotted.matches).toEqual([{ end: 15, start: 7 }]);
  expect(text.slice(dotted.matches[0]?.start, dotted.matches[0]?.end)).toBe(
    "\u0130stanbul",
  );
});

test("caps matches at maxMatches and flags truncation", () => {
  const result = findTextMatches("a a a a a", "a", { maxMatches: 3 });
  expect(result).toEqual({
    matches: [
      { end: 1, start: 0 },
      { end: 3, start: 2 },
      { end: 5, start: 4 },
    ],
    truncated: true,
  });

  const exact = findTextMatches("a a a", "a", { maxMatches: 3 });
  expect(exact.truncated).toBe(false);
  expect(exact.matches).toHaveLength(3);
});

test("splits text into plain, match, and active-match segments", () => {
  const text = "one two one";
  const { matches } = findTextMatches(text, "one");
  expect(splitTextWithMatches(text, matches, 1)).toEqual([
    { kind: "match", matchIndex: 0, start: 0, text: "one" },
    { kind: "plain", start: 3, text: " two " },
    { kind: "active-match", matchIndex: 1, start: 8, text: "one" },
  ]);
});

test("preserves approximate match index across edits", () => {
  const before = findTextMatches("foo bar foo baz foo", "foo").matches;
  const after = findTextMatches("foo bar qux baz foo", "foo").matches;
  // Previous active match was index 1 (start 8); next match at/after 8 is index 1 (start 16).
  expect(pickPreservedMatchIndex(before, 1, after)).toBe(1);
  // Previous active match was at end (start 16); after removing tail match, clamps to final match.
  const trimmed = findTextMatches("foo bar", "foo").matches;
  expect(pickPreservedMatchIndex(before, 2, trimmed)).toBe(0);
  expect(pickPreservedMatchIndex(before, 0, [])).toBe(-1);
});

test("extracts compact single-line selections only", () => {
  expect(extractInlineSelectionQuery("hello")).toBe("hello");
  expect(extractInlineSelectionQuery("")).toBeNull();
  expect(extractInlineSelectionQuery("line1\nline2")).toBeNull();
  expect(extractInlineSelectionQuery("x".repeat(201))).toBeNull();
});
