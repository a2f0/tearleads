import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadApiSurfaceHistory } from "../apiSurface";
import { buildClientScript } from "../clientScript";
import { loadCodebaseLinesHistory } from "../codebaseLines";
import { loadEpochLedger } from "../epochs/epochs";
import { loadRustCoreBenchmarks } from "../rustCore";
import { renderSite } from "../site";
import {
  assertReviewsSummaryFresh,
  loadOptionalReviewsSummary,
  loadReviewsSummary,
  parseReviewsSummary,
} from "./reviews";
import { reviewsExplorerDefaults } from "./reviewsExplorerState";
import { renderReviewsView, reviewsTabLabel } from "./reviewsView";

const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixturePath = resolve(srcDir, "fixtures", "reviewsSummary.json");
const fixtureV2Path = resolve(srcDir, "fixtures", "reviewsSummaryV2.json");
const resultsDir = resolve(srcDir, "..", "..", "performance", "results");
const rustCoreBenchmarksPath = resolve(
  resultsDir,
  "rust-core",
  "benchmarks.json",
);
const codebaseLinesPath = resolve(srcDir, "..", "data", "codebaseLines.json");
const apiSurfacePath = resolve(srcDir, "..", "data", "apiSurface.json");

describe("reviews summary loader and static view", () => {
  test("parses committed fixture, rejects forbidden fields, and enforces freshness", async () => {
    const summary = await loadReviewsSummary(fixturePath);
    expect(summary.totals.runs).toBe(15);
    expect(summary.recentPrs).toHaveLength(2);
    expect(reviewsTabLabel(summary)).toBe("Agent Reviews (15 runs)");

    expect(() =>
      parseReviewsSummary({ ...summary, machineId: "should-never-exist" }),
    ).toThrow(/Unexpected field/);
    expect(() =>
      parseReviewsSummary({
        ...summary,
        recentPrs: [
          {
            ...summary.recentPrs[0],
            url: "https://github.com/a2f0/tearleads/pull/9999",
          },
        ],
      }),
    ).toThrow(/Invalid GitHub PR URL/);
    expect(() =>
      parseReviewsSummary({
        ...summary,
        recentPrs: [
          {
            ...summary.recentPrs[0],
            repo: "a2f0/private-repo",
            url: "https://github.com/a2f0/private-repo/pull/4077",
          },
        ],
      }),
    ).toThrow(/not listed in repositories/);
    expect(() =>
      parseReviewsSummary({
        ...summary,
        daily: [{ ...summary.daily[0], date: "2026-02-30" }],
      }),
    ).toThrow(/Invalid YYYY-MM-DD date/);
    expect(() =>
      parseReviewsSummary({
        ...summary,
        daily: [summary.daily[0], summary.daily[0]],
      }),
    ).toThrow(/strictly ascending and unique/);
    expect(() =>
      parseReviewsSummary({
        ...summary,
        daily: [...summary.daily].reverse(),
      }),
    ).toThrow(/strictly ascending and unique/);
    expect(() =>
      parseReviewsSummary({ ...summary, generatedAt: "Dec 18, 2026" }),
    ).toThrow(/UTC ISO-8601/);
    expect(() =>
      parseReviewsSummary({
        ...summary,
        failuresByReason: { "arbitrary-unlisted-reason": 1 },
      }),
    ).toThrow(/Unexpected key/);

    expect(() =>
      assertReviewsSummaryFresh(
        summary,
        36,
        Date.parse("2026-12-19T12:00:00.000Z"),
      ),
    ).not.toThrow();
    expect(() =>
      assertReviewsSummaryFresh(
        summary,
        36,
        Date.parse("2026-12-18T11:00:00.000Z"),
      ),
    ).toThrow(/in the future/);
    expect(() =>
      assertReviewsSummaryFresh(
        summary,
        36,
        Date.parse("2026-12-20T06:00:00.000Z"),
      ),
    ).toThrow(/stale/);

    expect(await loadOptionalReviewsSummary(undefined)).toBeUndefined();
    expect(await loadOptionalReviewsSummary("  ")).toBeUndefined();
    const fresh = await loadOptionalReviewsSummary(
      fixturePath,
      "36",
      Date.parse("2026-12-19T00:00:00.000Z"),
    );
    expect(fresh?.totals.runs).toBe(15);
    await expect(
      loadOptionalReviewsSummary(
        fixturePath,
        "12",
        Date.parse("2026-12-19T12:00:00.000Z"),
      ),
    ).rejects.toThrow(/stale/);
  });

  test("renders static Reviews tab with zero browser fetch, omits it when absent, and keeps SEO by tier", async () => {
    const [epochs, codebase, apiSurface, rustCore, reviews] = await Promise.all(
      [
        loadEpochLedger(resultsDir),
        loadCodebaseLinesHistory(codebaseLinesPath),
        loadApiSurfaceHistory(apiSurfacePath),
        loadRustCoreBenchmarks(rustCoreBenchmarksPath),
        loadReviewsSummary(fixturePath),
      ],
    );

    const withReviews = renderSite({
      epochs,
      codebase,
      apiSurface,
      rustCore,
      reviews,
      environment: "production",
    });
    const htmlWith = withReviews.get("index.html") ?? "";
    expect(htmlWith).toContain('id="tab-reviews"');
    expect(htmlWith).toContain("Agent Reviews (15 runs)");
    expect(htmlWith).toContain('id="reviews-groups-table"');
    expect(htmlWith).toContain('id="reviews-rounds-table"');
    expect(htmlWith).toContain('id="reviews-recent-prs"');
    expect(htmlWith).toContain("3/12 reviewed runs");
    expect(htmlWith).toContain("2/5 (40%)");
    expect(htmlWith).toContain("5 backfill");
    expect(htmlWith).toContain("https://github.com/a2f0/tearleads/pull/4077");
    expect(htmlWith).not.toContain("fetch(");

    const withoutReviews = renderSite({
      epochs,
      codebase,
      apiSurface,
      rustCore,
      environment: "production",
    });
    const htmlWithout = withoutReviews.get("index.html") ?? "";
    expect(htmlWithout).not.toContain('id="tab-reviews"');
    expect(renderReviewsView(undefined)).toBe("");

    const v2 = await loadReviewsSummary(fixtureV2Path);
    const input = { epochs, codebase, apiSurface, rustCore, reviews: v2 };
    const production = renderSite({ ...input, environment: "production" });
    const staging = renderSite({ ...input, environment: "staging" });
    const prodHtml = production.get("index.html") ?? "";
    const stagingHtml = staging.get("index.html") ?? "";
    expect(prodHtml).toContain('id="reviews-filters"');
    expect(prodHtml).toContain('<link rel="canonical"');
    expect(prodHtml).not.toContain('name="robots" content="noindex');
    expect(prodHtml).not.toContain("fetch(");
    expect(production.has("sitemap.xml")).toBe(true);
    expect(stagingHtml).toContain('id="reviews-filters"');
    expect(stagingHtml).toContain('name="robots" content="noindex, nofollow"');
    expect(stagingHtml).not.toContain('rel="canonical"');
    expect(staging.has("sitemap.xml")).toBe(false);
  });

  test("parses the v2 fixture and keeps each version's key set closed", async () => {
    const summary = await loadReviewsSummary(fixtureV2Path);
    if (summary.schemaVersion !== 2) throw new Error("expected v2 fixture");
    expect(summary.totals.runs).toBe(15);
    expect(summary.totals.usage.cacheReadTokens).toBe(1_230_000);
    expect(summary.groups[0]?.usage.runsWithUsage).toBe(8);
    expect(summary.runRows).toHaveLength(15);
    expect(summary.byDiffSize.map((bucket) => bucket.bucket)).toEqual([
      "xs",
      "s",
      "m",
      "l",
      "xl",
      "unknown",
    ]);
    expect(summary.byRepository[0]?.repo).toBe("a2f0/tearleads");
    expect(reviewsTabLabel(summary)).toBe("Agent Reviews (15 runs)");

    const v1 = await loadReviewsSummary(fixturePath);
    expect(() =>
      parseReviewsSummary({ ...v1, runRows: summary.runRows }),
    ).toThrow(/Unexpected field 'root.runRows'/);
    expect(() =>
      parseReviewsSummary({ ...v1, totals: summary.totals }),
    ).toThrow(/Unexpected field 'totals.usage'/);
    expect(() => parseReviewsSummary({ ...v1, schemaVersion: 2 })).toThrow(
      /Missing field 'root.callerReviewerMatrix'/,
    );
    expect(() => parseReviewsSummary({ ...summary, schemaVersion: 3 })).toThrow(
      /Unsupported reviews summary schemaVersion '3'/,
    );
    const { runRows: _omitted, ...withoutRows } = summary;
    expect(() => parseReviewsSummary(withoutRows)).toThrow(
      /Missing field 'root.runRows'/,
    );
    expect(() =>
      parseReviewsSummary({ ...summary, totals: v1.totals }),
    ).toThrow(/Missing field 'totals.usage'/);
    expect(() =>
      parseReviewsSummary({
        ...summary,
        groups: [{ ...summary.groups[0], usage: { runsWithUsage: 1 } }],
      }),
    ).toThrow(/Missing field 'groups\[0\].usage.inputTokens'/);
    expect(() =>
      parseReviewsSummary({
        ...summary,
        totals: {
          ...summary.totals,
          usage: { ...summary.totals.usage, machineId: "x" },
        },
      }),
    ).toThrow(/Unexpected field 'totals.usage.machineId'/);
  });

  test("validates every v2 section's types, enums, ranges, and repositories", async () => {
    const summary = await loadReviewsSummary(fixtureV2Path);
    if (summary.schemaVersion !== 2) throw new Error("expected v2 fixture");
    const row = summary.runRows[0] ?? [];
    const withRow = (replacement: unknown) =>
      parseReviewsSummary({
        ...summary,
        runRows: [replacement, ...summary.runRows.slice(1)],
      });
    const rowWith = (index: number, value: unknown) =>
      row.map((item, i) => (i === index ? value : item));
    expect(() => withRow(row.slice(0, 8))).toThrow(/Expected 9 elements/);
    expect(() => withRow([...row, "extra"])).toThrow(/Expected 9 elements/);
    expect(() => withRow({ date: row[0] })).toThrow(/Expected array/);
    expect(() => withRow(rowWith(0, "2026-02-30"))).toThrow(
      /Invalid YYYY-MM-DD date in runRows\[0\]/,
    );
    expect(() => withRow(rowWith(1, 2))).toThrow(/repoIndex out of range/);
    expect(() => withRow(rowWith(1, -1))).toThrow(/non-negative integer/);
    expect(() => withRow(rowWith(1, 0.5))).toThrow(/non-negative integer/);
    expect(() => withRow(rowWith(2, "gemini"))).toThrow(/Invalid reviewer/);
    expect(() => withRow(rowWith(3, "ultra"))).toThrow(/Invalid effort/);
    expect(() => withRow(rowWith(4, "replay"))).toThrow(/Invalid source/);
    expect(() => withRow(rowWith(5, "clean"))).toThrow(/Invalid status/);
    expect(() => withRow(rowWith(6, -5))).toThrow(/durationMs/);
    expect(() => withRow(rowWith(7, "someone"))).toThrow(/Invalid requestedBy/);
    expect(() => withRow(rowWith(8, "huge"))).toThrow(/Invalid diffBucket/);
    expect(
      parseReviewsSummary({
        ...summary,
        runRows: summary.runRows.map((item, i) =>
          i === 0 ? rowWith(6, null) : item,
        ),
      }).schemaVersion,
    ).toBe(2);

    expect(() =>
      parseReviewsSummary({
        ...summary,
        byRepository: [{ ...summary.byRepository[0], repo: "a2f0/private" }],
      }),
    ).toThrow(/not listed in repositories/);
    expect(() =>
      parseReviewsSummary({
        ...summary,
        byRepository: [summary.byRepository[0], summary.byRepository[0]],
      }),
    ).toThrow(/Duplicate repo in byRepository/);
    expect(() =>
      parseReviewsSummary({
        ...summary,
        repositories: [...summary.repositories, "a2f0/tearleads"],
      }),
    ).toThrow(/Duplicate repo in repositories/);
    expect(() =>
      parseReviewsSummary({ ...summary, runRows: summary.runRows.slice(1) }),
    ).toThrow(/runRows has 14 rows but totals.runs is 15/);
    expect(() =>
      parseReviewsSummary({
        ...summary,
        byDiffSize: [...summary.byDiffSize].reverse(),
      }),
    ).toThrow(/Expected bucket 'xs'/);
    expect(() =>
      parseReviewsSummary({
        ...summary,
        byDiffSize: summary.byDiffSize.slice(1),
      }),
    ).toThrow(/Expected 6 buckets/);
    expect(() =>
      parseReviewsSummary({
        ...summary,
        byDiffSize: summary.byDiffSize.map((bucket) =>
          bucket.bucket === "unknown" ? { ...bucket, usdPerKib: 0.1 } : bucket,
        ),
      }),
    ).toThrow(/Expected null per-KiB rates/);
    const firstCell = summary.callerReviewerMatrix[0];
    expect(() =>
      parseReviewsSummary({
        ...summary,
        callerReviewerMatrix: [firstCell, firstCell],
      }),
    ).toThrow(/Duplicate callerReviewerMatrix pair/);
    expect(() =>
      parseReviewsSummary({
        ...summary,
        callerReviewerMatrix: [{ ...firstCell, requestedBy: "gemini" }],
      }),
    ).toThrow(/Invalid requestedBy/);
    expect(() =>
      parseReviewsSummary({
        ...summary,
        retryStats: { ...summary.retryStats, recoveredRuns: 3 },
      }),
    ).toThrow(/recoveredRuns <= multiAttemptRuns/);
    expect(() =>
      parseReviewsSummary({
        ...summary,
        turnaround: { ...summary.turnaround, medianReviewShareOfLifetime: 1.2 },
      }),
    ).toThrow(/within \[0, 1\]/);
    expect(() =>
      parseReviewsSummary({
        ...summary,
        turnaround: { ...summary.turnaround, p50FirstReviewToCleanMs: 1.5 },
      }),
    ).toThrow(/non-negative integer/);
  });

  test("renders v2 panels and the run explorer payload only for v2", async () => {
    const [v1, v2] = await Promise.all([
      loadReviewsSummary(fixturePath),
      loadReviewsSummary(fixtureV2Path),
    ]);
    if (v2.schemaVersion !== 2) throw new Error("expected v2 fixture");
    const v2Html = renderReviewsView(v2);
    for (const id of [
      "reviews-filters",
      "reviews-explorer-output",
      "reviews-explorer-compare",
      "reviews-explorer-groups",
      "reviews-caller-matrix",
      "reviews-diff-size",
      "reviews-usage",
      "reviews-retries",
      "reviews-by-repository",
      "reviews-groups-table",
    ]) {
      expect(v2Html).toContain(`id="${id}"`);
    }
    expect(v2Html).toContain("All public repos except a2f0/tearleads");
    expect(v2Html).toContain("15 of 15 runs match.");
    expect(v2Html).toContain("75.0%");
    expect(v2Html).toContain("18.3%");
    expect(v2Html).toContain("$0.01953");
    expect(v2Html).toContain("2h 20m / 3h 45m");
    expect(v2Html).toContain("<strong>1 run</strong>");
    expect(v2Html).toContain("median 1.5 rounds");
    const payload =
      /<script type="application\/json" id="reviews-data">(.*?)<\/script>/u.exec(
        v2Html,
      )?.[1];
    expect(JSON.parse(payload ?? "null")).toEqual({
      repositories: v2.repositories,
      runRows: v2.runRows,
    });

    const fields = [...v2Html.matchAll(/data-rv-filter="([a-z]+)"/gu)].map(
      (match) => match[1],
    );
    expect(fields).toEqual(Object.keys(reviewsExplorerDefaults()));
    expect(v2Html).toContain("data-rv-reset");
    const script = buildClientScript();
    const hooks = [
      'getElementById("reviews-filters")',
      'getElementById("reviews-data")',
      'getElementById("reviews-explorer-output")',
      "select[data-rv-filter]",
      "[data-rv-reset]",
      "sel.dataset.rvFilter",
    ];
    expect(hooks.filter((hook) => !script.includes(hook))).toEqual([]);

    const v1Html = renderReviewsView(v1);
    expect(v1Html).toContain('id="reviews-groups-table"');
    expect(v1Html).not.toContain('id="reviews-filters"');
    expect(v1Html).not.toContain('id="reviews-data"');
    expect(v1Html).not.toContain('id="reviews-caller-matrix"');
  });

  test("validateReviewsSummary.ts accepts v1 and v2 fixtures and rejects a broken v2 summary", async () => {
    const script = resolve(
      srcDir,
      "..",
      "scripts",
      "validateReviewsSummary.ts",
    );
    const run = (path: string) =>
      Bun.spawnSync([process.execPath, script, path], { stderr: "pipe" });
    expect(run(fixturePath).exitCode).toBe(0);
    expect(run(fixtureV2Path).exitCode).toBe(0);
    const summary = await loadReviewsSummary(fixtureV2Path);
    if (summary.schemaVersion !== 2) throw new Error("expected v2 fixture");
    const brokenDir = mkdtempSync(join(tmpdir(), "reviews-v2-"));
    try {
      const brokenPath = resolve(brokenDir, "summary.json");
      await Bun.write(
        brokenPath,
        JSON.stringify({
          ...summary,
          runRows: [summary.runRows[0]?.slice(0, 8)],
        }),
      );
      const broken = run(brokenPath);
      expect(broken.exitCode).toBe(1);
      expect(broken.stderr.toString()).toContain("Expected 9 elements");
    } finally {
      rmSync(brokenDir, { recursive: true, force: true });
    }
  });
});
