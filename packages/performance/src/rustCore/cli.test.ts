import { expect, test } from "bun:test";
import { DEFAULT_LEDGER_PATH, parseCliArgs } from "./cli";

test("an unrecorded run needs no arguments", () => {
  expect(parseCliArgs([])).toEqual({
    record: false,
    id: "unrecorded",
    label: "Unrecorded run",
    samples: 7,
    outputPath: DEFAULT_LEDGER_PATH,
    suiteIds: [],
  });
  expect(
    parseCliArgs(["--samples", "3", "--suite", "hash", "--suite", "pqc"]),
  ).toMatchObject({ samples: 3, suiteIds: ["hash", "pqc"] });
});

test("a recorded run names itself and measures every suite", () => {
  expect(
    parseCliArgs([
      "--record",
      "--id",
      "002-wave0",
      "--label",
      "Wave 0",
      "--pr",
      "3700",
    ]),
  ).toMatchObject({ record: true, id: "002-wave0", label: "Wave 0", pr: 3700 });
  expect(() => parseCliArgs(["--record"])).toThrow("requires --id and --label");
  expect(() => parseCliArgs(["--record", "--id", "002"])).toThrow(
    "requires --id and --label",
  );
  expect(() =>
    parseCliArgs(["--record", "--id", "x", "--label", "y", "--suite", "hash"]),
  ).toThrow("measures every suite");
});

test("the backend is declared per operation, not on the command line", () => {
  expect(() => parseCliArgs(["--backend", "rust-wasm"])).toThrow(
    "Unknown argument: --backend",
  );
  // An unknown flag is named as such even when nothing follows it.
  expect(() => parseCliArgs(["--help"])).toThrow("Unknown argument: --help");
  expect(() => parseCliArgs(["--samples", "0"])).toThrow("positive integer");
  expect(() => parseCliArgs(["--id"])).toThrow("--id requires a value");
});
