import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CleanupPass,
  CODEBASE_LINES_SCHEMA_VERSION,
  type CodebaseDaySnapshot,
  loadCodebaseLinesHistory,
} from "./codebaseLines";
import {
  classifyCleanupSubject,
  finalizeCleanupPasses,
  findPendingPassTargets,
  findPendingTargets,
  parseCollectLinesArgs,
  selectCleanupPassTargets,
  selectLatestCommitsByDate,
  toCompactSplitMap,
  validateTargetPrs,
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

  test("classifies squash-merged refactor, cleanup, and test subjects by skill keyword", () => {
    expect(
      classifyCleanupSubject("refactor(app): deslopify package (#2080)"),
    ).toEqual({ kind: "deslop", pr: 2080 });
    expect(
      classifyCleanupSubject("refactor(api): de-slop cleanup (#2042)"),
    ).toEqual({ kind: "deslop", pr: 2042 });
    expect(
      classifyCleanupSubject("test(api): deslop route test fixtures (#3550)"),
    ).toEqual({ kind: "deslop", pr: 3550 });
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
      "test(api): cover greenfield baseline (#3551)",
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

  test("parses collectLines CLI flags and rejects empty or invalid values", () => {
    expect(parseCollectLinesArgs([])).toEqual({ full: false, prs: [] });
    expect(
      parseCollectLinesArgs([
        "--full",
        "--agent",
        " Gemini 4 Neon ",
        "--effort",
        " High ",
        "--pr",
        "#3539",
        "--pr",
        "3536",
        "--pr",
        "3539",
      ]),
    ).toEqual({
      full: true,
      agent: "Gemini 4 Neon",
      effort: "high",
      prs: [3536, 3539],
    });
    expect(() => parseCollectLinesArgs(["--agent", "  "])).toThrow(
      /--agent must not be empty/u,
    );
    expect(() => parseCollectLinesArgs(["--effort", "  "])).toThrow(
      /--effort must not be empty/u,
    );
    expect(() => parseCollectLinesArgs(["--pr", "3539"])).toThrow(
      /--pr requires --agent or --effort/u,
    );
    expect(() => parseCollectLinesArgs(["--agent", "Gemini 4 Neon"])).toThrow(
      /require at least one --pr/u,
    );
    expect(() => parseCollectLinesArgs(["--effort", "high"])).toThrow(
      /require at least one --pr/u,
    );
    expect(() =>
      parseCollectLinesArgs(["--pr", "0", "--agent", "Claude"]),
    ).toThrow(/positive integer/u);
    expect(() => parseCollectLinesArgs(["--bogus"])).toThrow(
      /Unknown option: --bogus/u,
    );
  });

  test("finalizeCleanupPasses stamps targeted PRs without backfilling or mutating history", () => {
    const totals = {
      source: { files: 1, blank: 0, comment: 0, code: 10 },
      test: { files: 0, blank: 0, comment: 0, code: 0 },
    };
    const oldTarget = {
      kind: "deslop" as const,
      pr: 10,
      date: "2026-11-30",
      revision: "aaa111",
      parent: "000000",
      subject: "refactor(app): deslop old (#10)",
    };
    const newTarget = {
      kind: "deslop" as const,
      pr: 12,
      date: "2026-12-01",
      revision: "ccc333",
      parent: "bbb222",
      subject: "refactor(app): deslop new (#12)",
    };
    const oldPass: CleanupPass = {
      ...oldTarget,
      before: totals,
      after: totals,
    };
    const measuredNew: CleanupPass = {
      ...newTarget,
      before: totals,
      after: totals,
    };
    const existingOnDisk = new Map([[oldPass.revision, oldPass]]);

    // Incremental run stamps only the targeted PR and preserves unattributed history.
    const incremental = finalizeCleanupPasses({
      passTargets: [oldTarget, newTarget],
      existingPassesByRevision: existingOnDisk,
      measuredPasses: [measuredNew],
      options: {
        full: false,
        agent: "Gemini 4 Neon",
        effort: "high",
        prs: [12],
      },
    });
    expect(existingOnDisk.size).toBe(1);
    expect(incremental.updatedCount).toBe(0);
    expect(incremental.passes[0]).not.toHaveProperty("agent");
    expect(incremental.passes[1]).toMatchObject({
      pr: 12,
      agent: "Gemini 4 Neon",
      effort: "high",
    });

    // Full rebuild carries forward prior attribution when re-measured without flags.
    const attributedHistory = new Map([
      [oldPass.revision, oldPass],
      [
        measuredNew.revision,
        { ...measuredNew, agent: "Gemini 4 Neon", effort: "high" },
      ],
    ]);
    const rebuilt = finalizeCleanupPasses({
      passTargets: [oldTarget, newTarget],
      existingPassesByRevision: attributedHistory,
      measuredPasses: [oldPass, measuredNew],
      options: { full: true, prs: [] },
    });
    expect(rebuilt.passes[0]).not.toHaveProperty("agent");
    expect(rebuilt.passes[1]).toMatchObject({
      pr: 12,
      agent: "Gemini 4 Neon",
      effort: "high",
    });

    // Explicit --pr annotates an already-recorded pass without re-measuring.
    const annotated = finalizeCleanupPasses({
      passTargets: [oldTarget, newTarget],
      existingPassesByRevision: attributedHistory,
      measuredPasses: [],
      options: {
        full: false,
        agent: "Claude Opus 4.7",
        effort: "max",
        prs: [12],
      },
    });
    expect(annotated.updatedCount).toBe(1);
    expect(annotated.passes[0]).not.toHaveProperty("agent");
    expect(annotated.passes[1]).toMatchObject({
      pr: 12,
      agent: "Claude Opus 4.7",
      effort: "max",
    });

    expect(() => validateTargetPrs([oldTarget], [999])).toThrow(
      /Unknown cleanup pass PR: #999/u,
    );
  });
});

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("loadCodebaseLinesHistory attribution", () => {
  test("reads optional agent and effort and rejects empty strings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tearleads-metrics-lines-test-"));
    tempDirs.push(dir);
    const totals = {
      source: { files: 1, blank: 0, comment: 0, code: 10 },
      test: { files: 0, blank: 0, comment: 0, code: 0 },
    };
    const validPath = join(dir, "valid.json");
    await writeFile(
      validPath,
      JSON.stringify({
        schemaVersion: CODEBASE_LINES_SCHEMA_VERSION,
        generatedAt: "2026-12-01T00:00:00.000Z",
        days: [],
        cleanupPasses: [
          {
            kind: "deslop",
            pr: 10,
            date: "2026-11-30",
            revision: "aaa111",
            parent: "000000",
            subject: "refactor(app): deslop old (#10)",
            before: totals,
            after: totals,
          },
          {
            kind: "deslop",
            pr: 12,
            date: "2026-12-01",
            revision: "ccc333",
            parent: "bbb222",
            subject: "refactor(app): deslop new (#12)",
            before: totals,
            after: totals,
            agent: " Gemini 4 Neon ",
            effort: " high ",
          },
        ],
      }),
    );
    const loaded = await loadCodebaseLinesHistory(validPath);
    expect(loaded.cleanupPasses[0]).not.toHaveProperty("agent");
    expect(loaded.cleanupPasses[0]).not.toHaveProperty("effort");
    expect(loaded.cleanupPasses[1]).toMatchObject({
      pr: 12,
      agent: "Gemini 4 Neon",
      effort: "high",
    });

    const invalidPath = join(dir, "invalid.json");
    await writeFile(
      invalidPath,
      JSON.stringify({
        schemaVersion: CODEBASE_LINES_SCHEMA_VERSION,
        generatedAt: "2026-12-01T00:00:00.000Z",
        days: [],
        cleanupPasses: [
          {
            kind: "deslop",
            pr: 13,
            date: "2026-12-01",
            revision: "ddd444",
            parent: "ccc333",
            subject: "refactor(app): deslop empty (#13)",
            before: totals,
            after: totals,
            agent: "   ",
          },
        ],
      }),
    );
    await expect(loadCodebaseLinesHistory(invalidPath)).rejects.toThrow(
      /Expected non-empty string at cleanupPasses\[0\]\.agent/u,
    );

    const invalidGeneratedPath = join(dir, "invalid-generated.json");
    await writeFile(
      invalidGeneratedPath,
      JSON.stringify({
        schemaVersion: CODEBASE_LINES_SCHEMA_VERSION,
        generatedAt: "2026-12-01T00:00:00.000Z",
        days: [
          {
            date: "2026-12-01",
            revision: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            source: { files: 1, blank: 0, comment: 0, code: 10 },
            test: { files: 0, blank: 0, comment: 0, code: 0 },
            generated: { files: 1, blank: 0, comment: 0, code: -5 },
            modules: {},
            languages: {},
          },
        ],
        cleanupPasses: [],
      }),
    );
    await expect(
      loadCodebaseLinesHistory(invalidGeneratedPath),
    ).rejects.toThrow(
      /Expected non-negative integer at days\[0\]\.generated\.code/u,
    );
  });
});
