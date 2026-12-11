import { expect, test } from "bun:test";
import { parseRefreshOptions } from "./options";

test("defaults cover three account sizes and both modes", () => {
  expect(parseRefreshOptions([])).toEqual({
    documents: [10, 100, 1000],
    perFolder: 10,
    samples: 2,
    quietMs: 1000,
    peerEdits: 3,
    modes: ["catch-up", "rebuild"],
  });
  expect(parseRefreshOptions(["--help"])).toBeNull();
});

test("flags set each option", () => {
  expect(
    parseRefreshOptions([
      "--documents",
      "5,50",
      "--per-folder",
      "25",
      "--samples",
      "1",
      "--quiet-ms",
      "250",
      "--peer-edits",
      "0",
      "--modes",
      "rebuild",
    ]),
  ).toEqual({
    documents: [5, 50],
    perFolder: 25,
    samples: 1,
    quietMs: 250,
    peerEdits: 0,
    modes: ["rebuild"],
  });
});

test("invalid flags are refused", () => {
  expect(() => parseRefreshOptions(["--documents", "50,5"])).toThrow(
    "strictly ascending",
  );
  expect(() => parseRefreshOptions(["--modes", "catch-up,full"])).toThrow(
    "distinct modes from catch-up, rebuild",
  );
  expect(() => parseRefreshOptions(["--modes", "rebuild,rebuild"])).toThrow(
    "distinct modes",
  );
  expect(() => parseRefreshOptions(["--samples"])).toThrow("needs a value");
  expect(() => parseRefreshOptions(["--sizes", "5"])).toThrow(
    "Unknown option --sizes",
  );
});
