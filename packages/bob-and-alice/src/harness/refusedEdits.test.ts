import { expect, test } from "bun:test";
import { addsOnly } from "./refusedEdits";

const KNOWN = "seed\nalice\n";
const LINES = new Set(["bob", "bob again"]);

test.each([
  ["the known text", KNOWN],
  ["a waiting line after it", "seed\nalice\nbob\n"],
  ["a waiting line before newer text", "seed\nbob\nalice\n"],
  ["every waiting line", "seed\nbob\nalice\nbob again\n"],
])("accepts %s", (_, text) => {
  expect(addsOnly(LINES, text, KNOWN)).toBe(true);
});

test.each([
  ["a lost line", "seed\nbob\n"],
  ["an empty note", ""],
  ["lines out of order", "alice\nseed\nbob\n"],
  ["a line of somebody else", "seed\nalice\nbob\ncarol\n"],
  ["a damaged line", "seed\nalibobce\n"],
  ["a repeated line", "seed\nalice\nalice\nbob\n"],
  ["a waiting line sent twice", "seed\nalice\nbob\nbob\n"],
])("refuses %s", (_, text) => {
  expect(addsOnly(LINES, text, KNOWN)).toBe(false);
});
