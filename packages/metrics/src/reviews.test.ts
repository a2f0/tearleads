import { describe, expect, test } from "bun:test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadApiSurfaceHistory } from "./apiSurface";
import { loadCodebaseLinesHistory } from "./codebaseLines";
import { loadEpochLedger } from "./epochs";
import {
  assertReviewsSummaryFresh,
  loadOptionalReviewsSummary,
  loadReviewsSummary,
  parseReviewsSummary,
} from "./reviews";
import { renderReviewsView, reviewsTabLabel } from "./reviewsView";
import { loadRustCoreBenchmarks } from "./rustCore";
import { renderSite } from "./site";

const srcDir = dirname(fileURLToPath(import.meta.url));
const fixturePath = resolve(srcDir, "fixtures", "reviewsSummary.json");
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

  test("renders static Reviews tab with zero browser fetch and omits tab when absent", async () => {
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
  });
});
