import { describe, expect, test } from "bun:test";
import { parseEpochOptions } from "./options";

describe("parseEpochOptions", () => {
  test("parses record, analyze, and render options and rejects malformed integers", () => {
    expect(parseEpochOptions(["--help"])).toBeNull();
    expect(
      parseEpochOptions([
        "record",
        "--epoch",
        "3",
        "--id",
        "000-baseline",
        "--label",
        "Clean main",
        "--kind",
        "baseline",
        "--pr",
        "3410",
        "--issues",
        "#3396,3342",
        "--agent",
        " Claude Opus 4.7 ",
        "--effort",
        " high ",
        "--canaries",
        "c.json",
        "--hydration",
        "h.json",
      ]),
    ).toEqual({
      mode: "record",
      epoch: 3,
      id: "000-baseline",
      label: "Clean main",
      kind: "baseline",
      pr: 3410,
      issues: [3342, 3396],
      agent: "Claude Opus 4.7",
      effort: "high",
      canaries: "c.json",
      hydration: "h.json",
    });
    expect(
      parseEpochOptions([
        "analyze",
        "--epoch",
        "3",
        "--from-epoch",
        "2",
        "--to-epoch",
        "3",
        "--from",
        "a",
        "--to",
        "b",
        "--json",
      ]),
    ).toEqual({
      mode: "analyze",
      epoch: 3,
      fromEpoch: 2,
      toEpoch: 3,
      from: "a",
      to: "b",
      json: true,
    });
    expect(parseEpochOptions(["render", "--epoch", "3"])).toEqual({
      mode: "render",
      epoch: 3,
    });
    expect(() => parseEpochOptions(["render", "--epoch", "1"])).toThrow(
      /integer >= 2/u,
    );
    expect(() => parseEpochOptions(["analyze", "--from-epoch", "1"])).toThrow(
      /integer >= 2/u,
    );
    expect(() =>
      parseEpochOptions([
        "record",
        "--id",
        "a",
        "--label",
        "b",
        "--pr",
        "12abc",
      ]),
    ).toThrow(/positive integer/u);
    expect(() =>
      parseEpochOptions([
        "record",
        "--id",
        "a",
        "--label",
        "b",
        "--issues",
        "3396x",
      ]),
    ).toThrow(/Invalid issue number/u);
    expect(() =>
      parseEpochOptions(["record", "--id", "a", "--label", "b", "--json"]),
    ).toThrow(/Unknown option: --json/u);
    expect(() =>
      parseEpochOptions([
        "record",
        "--id",
        "a",
        "--label",
        "b",
        "--agent",
        " ",
      ]),
    ).toThrow(/--agent must not be empty/u);
    expect(() =>
      parseEpochOptions([
        "record",
        "--id",
        "a",
        "--label",
        "b",
        "--effort",
        " ",
      ]),
    ).toThrow(/--effort must not be empty/u);
    expect(() => parseEpochOptions(["bogus"])).toThrow(/Unknown subcommand/u);
  });
});
