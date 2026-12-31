import { describe, expect, test } from "bun:test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadReviewsSummary } from "./reviews";
import * as reviewsExplorer from "./reviewsExplorer";
import {
  dailyReviewRunTallies,
  filterReviewRunRows,
  type ReviewsExplorerFilters,
  type ReviewsExplorerRow,
  reviewerEffortTallies,
  reviewsBlockingRate,
  reviewsExplorerHtml,
  reviewsNearestRank,
  reviewsScopeLabel,
  tallyReviewRunRows,
} from "./reviewsExplorer";
import * as reviewsExplorerState from "./reviewsExplorerState";
import {
  nextReviewsExplorer,
  type ReviewsExplorerState,
  reviewsExplorerDefaults,
} from "./reviewsExplorerState";

const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixtureV2Path = resolve(srcDir, "fixtures", "reviewsSummaryV2.json");
const ALL = reviewsExplorerDefaults();
const REPOS = ["a2f0/agent-tool", "a2f0/tearleads"];

const ROWS: readonly ReviewsExplorerRow[] = [
  ["2026-12-17", 1, "codex", "high", "live", "reviewed", 1_000, "claude", "s"],
  [
    "2026-12-17",
    0,
    "claude",
    "xhigh",
    "backfill",
    "blocking",
    null,
    "unknown",
    "unknown",
  ],
  ["2026-12-18", 1, "codex", "high", "live", "failed", 3_000, "hermes", "m"],
  [
    "2026-12-18",
    1,
    "claude",
    "xhigh",
    "live",
    "abandoned",
    2_000,
    "codex",
    "xl",
  ],
  ["2026-12-18", 0, "codex", "xhigh", "live", "inProgress", null, "omp", "xs"],
];

function filters(
  overrides: Partial<ReviewsExplorerFilters>,
): ReviewsExplorerFilters {
  return { ...ALL, ...overrides };
}

describe("reviews run explorer", () => {
  test("filters rows by repository scope, reviewer, effort, and source", () => {
    expect(filterReviewRunRows(ROWS, ALL)).toHaveLength(5);
    expect(filterReviewRunRows(ROWS, filters({ repo: "1" }))).toHaveLength(3);
    expect(
      filterReviewRunRows(ROWS, filters({ repo: "except:1" })).map(
        (row) => row[1],
      ),
    ).toEqual([0, 0]);
    expect(
      filterReviewRunRows(ROWS, filters({ reviewer: "codex", effort: "high" })),
    ).toHaveLength(2);
    expect(
      filterReviewRunRows(ROWS, filters({ source: "backfill" })),
    ).toHaveLength(1);
    expect(
      filterReviewRunRows(ROWS, filters({ repo: "0", source: "backfill" })),
    ).toEqual(ROWS.slice(1, 2));
    expect(
      filterReviewRunRows(ROWS, filters({ reviewer: "agy" })),
    ).toHaveLength(0);
  });

  test("recounts totals, nearest-rank durations, days, and reviewer groups", () => {
    const tally = tallyReviewRunRows(ROWS);
    expect(tally).toEqual({
      runs: 5,
      live: 4,
      backfill: 1,
      reviewed: 1,
      blocking: 1,
      failed: 1,
      abandoned: 1,
      inProgress: 1,
      p50DurationMs: 2_000,
      p90DurationMs: 3_000,
    });
    expect(reviewsBlockingRate(tally)).toBe("1/2 (50%)");
    expect(reviewsBlockingRate(tallyReviewRunRows([]))).toBe("n/a");
    expect(reviewsNearestRank([], 50)).toBeNull();
    expect(reviewsNearestRank([5], 90)).toBe(5);
    expect(reviewsNearestRank([1, 2, 3, 4], 50)).toBe(2);
    expect(dailyReviewRunTallies([...ROWS].reverse())).toEqual([
      {
        date: "2026-12-17",
        runs: 2,
        reviewed: 1,
        blocking: 1,
        failedOrAbandoned: 0,
        inProgress: 0,
      },
      {
        date: "2026-12-18",
        runs: 3,
        reviewed: 0,
        blocking: 0,
        failedOrAbandoned: 2,
        inProgress: 1,
      },
    ]);
    expect(
      reviewerEffortTallies(ROWS).map(({ key, tally: t }) => [key, t.runs]),
    ).toEqual([
      ["claude · xhigh", 2],
      ["codex · high", 2],
      ["codex · xhigh", 1],
    ]);
  });

  test("compares one repository with every public repo and reports empty selections", () => {
    expect(reviewsScopeLabel("all", REPOS)).toBe("All public repos");
    expect(reviewsScopeLabel("1", REPOS)).toBe("a2f0/tearleads");
    expect(reviewsScopeLabel("except:1", REPOS)).toBe(
      "All public repos except a2f0/tearleads",
    );
    const all = reviewsExplorerHtml(ROWS, REPOS, ALL);
    expect(all).toContain("5 of 5 runs match.");
    expect(all.match(/<td><strong>All public repos<\/strong>/g)).toHaveLength(
      1,
    );
    const home = reviewsExplorerHtml(
      ROWS,
      REPOS,
      filters({ repo: "1", reviewer: "codex" }),
    );
    expect(home).toContain("2 of 5 runs match.");
    expect(home).toContain(
      "<td><strong>a2f0/tearleads</strong></td><td>2</td>",
    );
    expect(home).toContain(
      "<td><strong>All public repos</strong></td><td>3</td>",
    );
    expect(home).toContain("Daily review runs from 2026-12-17 to 2026-12-18");
    expect(reviewsExplorerHtml(ROWS, REPOS, ALL)).toContain(
      "2026-12-18: 3 runs (0 non-blocking, 0 blocking, 2 failed or abandoned, 1 in progress)",
    );
    const none = reviewsExplorerHtml(ROWS, REPOS, filters({ effort: "max" }));
    expect(none).toContain("0 of 5 runs match.");
    expect(none).toContain("No runs match these filters.");
    expect(none).not.toContain("<table");
  });

  test("state machine enables, selects, resets, and settles empty selections", () => {
    const count = (f: ReviewsExplorerFilters) =>
      filterReviewRunRows(ROWS, f).length;
    const initial: ReviewsExplorerState = { status: "static" };
    expect(nextReviewsExplorer(initial, { type: "reset" }, count)).toBe(
      initial,
    );
    expect(
      nextReviewsExplorer(
        initial,
        { type: "select", field: "repo", value: "1" },
        count,
      ),
    ).toBe(initial);
    const enabled = nextReviewsExplorer(initial, { type: "enable" }, count);
    expect(enabled).toEqual({ status: "showing", filters: ALL, matched: 5 });
    expect(nextReviewsExplorer(enabled, { type: "enable" }, count)).toBe(
      enabled,
    );
    const home = nextReviewsExplorer(
      enabled,
      { type: "select", field: "repo", value: "1" },
      count,
    );
    expect(home).toEqual({
      status: "showing",
      filters: filters({ repo: "1" }),
      matched: 3,
    });
    const empty = nextReviewsExplorer(
      home,
      { type: "select", field: "effort", value: "max" },
      count,
    );
    expect(empty).toEqual({
      status: "empty",
      filters: filters({ repo: "1", effort: "max" }),
    });
    expect(nextReviewsExplorer(empty, { type: "reset" }, count)).toEqual(
      enabled,
    );
  });

  test("embedded explorer functions evaluate in isolation against the v2 fixture", async () => {
    const summary = await loadReviewsSummary(fixtureV2Path);
    if (summary.schemaVersion !== 2) throw new Error("expected v2 fixture");
    const source = [reviewsExplorer, reviewsExplorerState]
      .flatMap((module) => Object.values(module))
      .filter((value) => typeof value === "function")
      .map((fn) => fn.toString())
      .join("\n");
    const runtime = new Function(
      `${source}\nreturn { nextReviewsExplorer, reviewsExplorerHtml, filterReviewRunRows };`,
    )();
    const count = (f: ReviewsExplorerFilters) =>
      runtime.filterReviewRunRows(summary.runRows, f).length;
    let state = runtime.nextReviewsExplorer(
      { status: "static" },
      { type: "enable" },
      count,
    );
    state = runtime.nextReviewsExplorer(
      state,
      { type: "select", field: "repo", value: "1" },
      count,
    );
    expect(state).toEqual({
      status: "showing",
      filters: filters({ repo: "1" }),
      matched: 8,
    });
    expect(
      runtime.reviewsExplorerHtml(
        summary.runRows,
        summary.repositories,
        state.filters,
      ),
    ).toBe(
      reviewsExplorerHtml(summary.runRows, summary.repositories, state.filters),
    );
    const tearleads = summary.byRepository.find(
      (repo) => repo.repo === "a2f0/tearleads",
    );
    expect(state.matched).toBe(tearleads?.runs ?? -1);
  });
});
