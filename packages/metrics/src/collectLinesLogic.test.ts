import { describe, expect, test } from "bun:test";
import type { CleanupPass, CodebaseDaySnapshot } from "./codebaseLines";
import {
  classifyCleanupSubject,
  findPendingPassTargets,
  findPendingTargets,
  selectCleanupPassTargets,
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

  test("classifies squash-merged refactor and cleanup subjects by skill keyword", () => {
    expect(
      classifyCleanupSubject("refactor(app): deslopify package (#2080)"),
    ).toEqual({ kind: "deslop", pr: 2080 });
    expect(
      classifyCleanupSubject("refactor(api): de-slop cleanup (#2042)"),
    ).toEqual({ kind: "deslop", pr: 2042 });
    expect(
      classifyCleanupSubject("cleanup: remove greenfield compat shims (#588)"),
    ).toEqual({ kind: "greenfield", pr: 588 });
    expect(
      classifyCleanupSubject("refactor!: Deslop the sync lane (#7)"),
    ).toEqual({ kind: "deslop", pr: 7 });
    for (const subject of [
      "feat(metrics): chart deslop passes (#3530)",
      "docs: add greenfield reset skills (#2310)",
      "chore(metrics): record deslop passes (#3531)",
      "refactor(app): split oversized calendar view (#3532)",
      "refactor(app): deslop calendar helpers",
      "refactor(app): greenfields of code (#3533)",
    ]) {
      expect(classifyCleanupSubject(subject)).toBeUndefined();
    }
  });

  test("selects cleanup passes oldest-first with each commit's first parent", () => {
    const log = [
      "ccc333\tbbb222 fff999\t2026-12-01\trefactor(app): deslop helpers (#12)",
      "bbb222\taaa111\t2026-12-01\tfeat(app): add calendar (#11)",
      "aaa111\t000000\t2026-11-30\tcleanup: drop greenfield shims (#10)",
      "000000\t\t2026-11-29\trefactor: deslop root commit (#9)",
    ].join("\n");
    expect(selectCleanupPassTargets(log)).toEqual([
      {
        kind: "greenfield",
        pr: 10,
        date: "2026-11-30",
        revision: "aaa111",
        parent: "000000",
        subject: "cleanup: drop greenfield shims (#10)",
      },
      {
        kind: "deslop",
        pr: 12,
        date: "2026-12-01",
        revision: "ccc333",
        parent: "bbb222",
        subject: "refactor(app): deslop helpers (#12)",
      },
    ]);
  });

  test("measures only passes that are new or whose parent or kind changed", () => {
    const totals = {
      source: { files: 1, blank: 0, comment: 0, code: 10 },
      test: { files: 0, blank: 0, comment: 0, code: 0 },
    };
    const cached: CleanupPass = {
      kind: "deslop",
      pr: 12,
      date: "2026-12-01",
      revision: "ccc333",
      parent: "bbb222",
      subject: "refactor(app): deslop helpers (#12)",
      before: totals,
      after: totals,
    };
    const targets = [
      { ...cached },
      { ...cached, revision: "ddd444", pr: 13 },
      { ...cached, revision: "eee555", parent: "ddd444" },
      { ...cached, revision: "fff666", kind: "greenfield" as const },
    ];
    const existing = new Map([
      [cached.revision, cached],
      ["eee555", { ...cached, revision: "eee555", parent: "stale" }],
      ["fff666", { ...cached, revision: "fff666" }],
    ]);
    expect(
      findPendingPassTargets(targets, existing).map(
        (target) => target.revision,
      ),
    ).toEqual(["ddd444", "eee555", "fff666"]);
  });
});
