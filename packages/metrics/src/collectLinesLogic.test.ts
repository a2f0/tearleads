import { describe, expect, test } from "bun:test";
import type { CodebaseDaySnapshot } from "./codebaseLines";
import {
  findPendingTargets,
  selectLatestCommitsByDate,
  toCompactSplitMap,
} from "./collectLinesLogic";

describe("collectLinesLogic", () => {
  test("selects the latest first-parent commit per day in chronological order", () => {
    const log = [
      "ccc333 2026-12-01",
      "bbb222 2026-12-01",
      "aaa111 2026-11-30",
      "000000 2026-11-29",
    ].join("\n");
    expect(selectLatestCommitsByDate(log)).toEqual([
      { date: "2026-11-29", revision: "000000" },
      { date: "2026-11-30", revision: "aaa111" },
      { date: "2026-12-01", revision: "ccc333" },
    ]);
  });

  test("identifies missing days and days whose head commit advanced", () => {
    const cached: CodebaseDaySnapshot = {
      date: "2026-11-30",
      revision: "aaa111",
      source: { files: 1, blank: 0, comment: 0, code: 10 },
      test: { files: 0, blank: 0, comment: 0, code: 0 },
      modules: {},
      languages: {},
    };
    const stale: CodebaseDaySnapshot = {
      ...cached,
      date: "2026-12-01",
      revision: "bbb222",
    };
    const existing = new Map([
      [cached.date, cached],
      [stale.date, stale],
    ]);
    const targets = [
      { date: "2026-11-29", revision: "000000" },
      { date: "2026-11-30", revision: "aaa111" },
      { date: "2026-12-01", revision: "ccc333" },
    ];
    expect(findPendingTargets(targets, existing)).toEqual([
      { date: "2026-11-29", revision: "000000" },
      { date: "2026-12-01", revision: "ccc333" },
    ]);
  });

  test("compacts split line stats to 4-int tuples and drops empty entries", () => {
    const compacted = toCompactSplitMap({
      "packages/api": {
        source: { files: 10, blank: 20, comment: 5, code: 300 },
        test: { files: 4, blank: 8, comment: 2, code: 120 },
      },
      commentOnly: {
        source: { files: 1, blank: 3, comment: 2, code: 0 },
        test: { files: 0, blank: 0, comment: 0, code: 0 },
      },
      empty: {
        source: { files: 0, blank: 0, comment: 0, code: 0 },
        test: { files: 0, blank: 0, comment: 0, code: 0 },
      },
    });
    expect(compacted).toEqual({
      "packages/api": [10, 300, 4, 120],
      commentOnly: [1, 0, 0, 0],
    });
  });
});
