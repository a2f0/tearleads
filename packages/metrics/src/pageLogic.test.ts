import { describe, expect, test } from "bun:test";
import * as checkpointCompareLogic from "./checkpoints/checkpointCompareLogic";
import * as pageLogic from "./pageLogic";
import {
  barShade,
  buildSvgAreaPath,
  buildSvgLinePath,
  chosenSummary,
  dailyChange,
  largestDays,
  largestDaysChart,
  largestDaysHeading,
  nextTooltip,
  placeTooltip,
  resolveHashRoute,
  routeRadioIds,
  stepGrid,
  sumSelectedSeries,
  type TooltipState,
  tabHashFor,
} from "./pageLogic";
import * as timeSeriesLogic from "./timeSeriesLogic";

describe("pageLogic state machine & pure helpers", () => {
  test("tooltip state machine handles hover, focus, blur, leave, and dismiss", () => {
    let state: TooltipState<string> = { status: "hidden" };
    state = nextTooltip(state, { type: "focus", target: "cell-a" });
    expect(state).toEqual({ status: "focus", target: "cell-a" });

    state = nextTooltip(state, { type: "enter", target: "cell-b" });
    expect(state).toEqual({
      status: "hover",
      target: "cell-b",
      focused: "cell-a",
    });

    state = nextTooltip(state, { type: "leave" });
    expect(state).toEqual({ status: "focus", target: "cell-a" });

    state = nextTooltip(state, { type: "dismiss" });
    expect(state).toEqual({ status: "hidden" });

    state = nextTooltip(state, { type: "enter", target: "cell-c" });
    state = nextTooltip(state, { type: "blur" });
    expect(state).toEqual({ status: "hover", target: "cell-c", focused: null });

    state = nextTooltip(state, { type: "leave" });
    expect(state).toEqual({ status: "hidden" });
  });

  test("places tooltip within viewport bounds and flips below near top edge", () => {
    const above = placeTooltip(
      { left: 100, top: 80, bottom: 96, width: 20 },
      { width: 120, height: 28 },
      800,
    );
    expect(above).toEqual({ left: 50, top: 46 });

    const flipped = placeTooltip(
      { left: 2, top: 10, bottom: 26, width: 20 },
      { width: 120, height: 28 },
      800,
    );
    expect(flipped).toEqual({ left: 8, top: 32 });
  });

  test("navigates grid coordinates with arrow keys", () => {
    expect(stepGrid("ArrowLeft", 2, 3)).toEqual([2, 2]);
    expect(stepGrid("ArrowRight", 2, 3)).toEqual([2, 4]);
    expect(stepGrid("ArrowUp", 2, 3)).toEqual([1, 3]);
    expect(stepGrid("ArrowDown", 2, 3)).toEqual([3, 3]);
    expect(stepGrid("Enter", 2, 3)).toBeNull();
  });

  test("sums selected codebase modules and generates SVG paths", () => {
    const days = [
      {
        date: "2026-04-01",
        modules: {
          "packages/api": [5, 100, 3, 50] as const,
          "packages/app": [8, 200, 4, 100] as const,
        },
      },
      {
        date: "2026-04-02",
        modules: {
          "packages/api": [6, 120, 3, 60] as const,
          "packages/app": [9, 240, 5, 120] as const,
        },
      },
    ];
    const summed = sumSelectedSeries(days, ["packages/api"]);
    expect(summed.sourceCode).toEqual([100, 120]);
    expect(summed.testCode).toEqual([50, 60]);
    expect(summed.sourceFiles).toEqual([5, 6]);
    expect(summed.testFiles).toEqual([3, 3]);
    expect(summed.testRatioPct).toEqual([50, 50]);

    const line = buildSvgLinePath([0, 50, 100], 220, 136, 10, 18, 26, 0, 100);
    expect(line).toBe("M10.0,110.0 L110.0,64.0 L210.0,18.0");
    const area = buildSvgAreaPath([0, 100], 220, 136, 10, 18, 26, 0, 100);
    expect(area).toContain("L210.0,110.0 L10.0,110.0 Z");
  });

  test("ranks the days that added the most code, largest and then earliest first", () => {
    expect(dailyChange([10, 30, 25, 45, 65])).toEqual([0, 20, -5, 20, 20]);
    expect(dailyChange([])).toEqual([]);
    // The first day has no previous day, a shrinking day never ranks, and equals keep date order.
    expect(largestDays([0, 20, -5, 20, 40], 10)).toEqual([4, 1, 3]);
    expect(largestDays([0, 20, -5, 20, 40], 2)).toEqual([4, 1]);
    expect(largestDays([0, -1, 0], 5)).toEqual([]);
    expect(largestDaysHeading(50)).toBe("The 50 largest days by code added");
    expect(largestDaysHeading(1)).toBe("The largest day by code added");
    expect(largestDaysHeading(0)).toBe("No day added code");
    expect([0, 1, 2, 3, 4, 5, 6, 7].map((place) => barShade(place, 8))).toEqual(
      [4, 4, 3, 3, 2, 2, 1, 1],
    );
  });

  test("draws the largest days as bars scaled to the largest, with empty columns after them", () => {
    const dates = ["2026-04-01", "2026-04-02", "2026-04-03", "2026-04-04"];
    const chart = largestDaysChart(
      dates,
      [100, 1100, 1000, 1400],
      [50, 1050, 1000, 1000],
      5,
      120,
    );
    expect(chart.heading).toBe("The 2 largest days by code added");
    expect(chart.peak).toBe(
      "Largest: Apr 2, 2026: +2,000 lines (+1,000 source, +1,000 test)",
    );
    const cells = chart.row.match(/<td[^>]*>/g) ?? [];
    expect(cells).toHaveLength(5);
    expect(chart.row.match(/<td><\/td>/g)).toHaveLength(3);
    expect(chart.row).toContain(
      '<td class="lb-bar" data-date="2026-04-02" aria-label="Apr 2, 2026: +2,000 lines (+1,000 source, +1,000 test)" tabindex="0"><span class="lb-fill" data-level="4" style="height:120px">',
    );
    // Apr 3 shrank, so it never ranks; Apr 4 added 400 lines: 400 / 2,000 of the height, the second half's shade.
    expect(chart.row).toContain(
      '<td class="lb-bar" data-date="2026-04-04" aria-label="Apr 4, 2026: +400 lines (+400 source, 0 test)" tabindex="-1"><span class="lb-fill" data-level="2" style="height:24px">',
    );
    expect(chart.row).not.toContain("2026-04-03");

    const ties = largestDaysChart(dates, [0, 10, 20, 21], [0, 0, 0, 0], 3, 100);
    expect(ties.row.match(/data-level="\d"/g)).toEqual([
      'data-level="4"',
      'data-level="4"',
      'data-level="2"',
    ]);
    expect(ties.row).toContain('style="height:10px"');

    const empty = largestDaysChart(dates, [5, 4, 3, 2], [0, 0, 0, 0], 2, 100);
    expect(empty).toEqual({
      heading: "No day added code",
      peak: "",
      row: "<tr><td></td><td></td></tr>",
    });
  });

  test("resolves section and checkpoint hash routes and filter summaries", () => {
    expect(resolveHashRoute("#epochs", ["e4/000-baseline"])).toEqual({
      section: "epochs",
      checkpointKey: null,
    });
    expect(resolveHashRoute("#core", ["e4/000-baseline"])).toEqual({
      section: "core",
    });
    expect(resolveHashRoute("#rust", ["e4/000-baseline"])).toEqual({
      section: "core",
    });
    expect(resolveHashRoute("#codebase", ["e4/000-baseline"])).toEqual({
      section: "codebase",
    });
    expect(resolveHashRoute("#api", ["e4/000-baseline"])).toEqual({
      section: "api",
    });
    expect(resolveHashRoute("#formal", ["e4/000-baseline"])).toEqual({
      section: "formal",
    });
    expect(resolveHashRoute("#ci", ["e4/000-baseline"])).toEqual({
      section: "ci",
    });
    expect(resolveHashRoute("#reviews", ["e4/000-baseline"])).toEqual({
      section: "reviews",
    });
    expect(resolveHashRoute("#e4/000-baseline", ["e4/000-baseline"])).toEqual({
      section: "epochs",
      checkpointKey: "e4/000-baseline",
    });
    expect(resolveHashRoute("#health", ["e4/000-baseline"])).toEqual({
      section: "health",
    });
    expect(resolveHashRoute("#unknown", ["e4/000-baseline"])).toBeNull();
    const checkpoints = ["e4/000-baseline"];
    expect(tabHashFor("view-health", null)).toBe("#health");
    expect(tabHashFor("view-lines", null)).toBe("#codebase");
    expect(routeRadioIds("health")).toEqual(["tab-codebase", "view-health"]);
    expect(routeRadioIds("codebase")).toEqual(["tab-codebase", "view-lines"]);
    expect(routeRadioIds("api")).toEqual(["tab-api"]);
    expect(tabHashFor("tab-epochs", null)).toBe("#epochs");
    expect(tabHashFor("tab-epochs", "e4/000-baseline")).toBe(
      "#e4/000-baseline",
    );
    expect(tabHashFor("tab-core", "e4/000-baseline")).toBe("#core");
    expect(tabHashFor("tab-codebase", null)).toBe("#codebase");
    expect(tabHashFor("tab-api", null)).toBe("#api");
    expect(tabHashFor("tab-formal", null)).toBe("#formal");
    expect(tabHashFor("tab-ci", null)).toBe("#ci");
    expect(tabHashFor("tab-reviews", null)).toBe("#reviews");
    expect(tabHashFor("scope-all", null)).toBeNull();
    for (const [tabId, activeCp, expected] of [
      ["tab-epochs", null, { section: "epochs", checkpointKey: null }],
      [
        "tab-epochs",
        "e4/000-baseline",
        { section: "epochs", checkpointKey: "e4/000-baseline" },
      ],
      ["tab-core", null, { section: "core" }],
      ["tab-codebase", null, { section: "codebase" }],
      ["tab-api", null, { section: "api" }],
      ["tab-formal", null, { section: "formal" }],
      ["tab-ci", null, { section: "ci" }],
      ["tab-reviews", null, { section: "reviews" }],
    ] as const) {
      const hash = tabHashFor(tabId, activeCp);
      expect(hash).not.toBeNull();
      expect(resolveHashRoute(hash ?? "", checkpoints)).toEqual(expected);
    }
    expect(chosenSummary([true, true], "module", "modules")).toBe(
      "All 2 modules",
    );
    expect(chosenSummary([true, false], "module", "modules")).toBe(
      "1 of 2 modules",
    );
    expect(chosenSummary([false, false], "module", "modules")).toBe(
      "No modules",
    );
  });

  test("embedded pure functions evaluate cleanly in isolation", () => {
    const source = [pageLogic, timeSeriesLogic, checkpointCompareLogic]
      .flatMap((mod) => Object.values(mod))
      .filter((value) => typeof value === "function")
      .map((fn) => fn.toString())
      .join("\n");
    const factory = new Function(
      `${source}\nreturn { nextTooltip, buildSvgAreaPath, formatShortIsoDate, resolveHashRoute, tabHashFor, largestDaysChart, transitionTimeSeriesControl, filterDatesByWindow, computeMovingAverage, transitionCheckpointCompare, renderCheckpointCompareHtml };`,
    );
    const runtime = factory();
    expect(
      runtime.nextTooltip({ status: "hidden" }, { type: "focus", target: "x" }),
    ).toEqual({ status: "focus", target: "x" });
    expect(
      runtime.buildSvgAreaPath([10, 20], 100, 60, 5, 10, 20, 0, 20),
    ).toContain("L95.0,40.0 L5.0,40.0 Z");
    expect(runtime.formatShortIsoDate("2026-12-01")).toBe("Dec 1, 2026");
    expect(runtime.resolveHashRoute("#codebase", [])).toEqual({
      section: "codebase",
    });
    expect(runtime.resolveHashRoute("#core", [])).toEqual({
      section: "core",
    });
    expect(runtime.resolveHashRoute("#formal", [])).toEqual({
      section: "formal",
    });
    expect(runtime.resolveHashRoute("#ci", [])).toEqual({
      section: "ci",
    });
    expect(runtime.resolveHashRoute("#reviews", [])).toEqual({
      section: "reviews",
    });
    expect(runtime.tabHashFor("tab-formal", null)).toBe("#formal");
    expect(runtime.tabHashFor("tab-ci", null)).toBe("#ci");
    expect(runtime.tabHashFor("tab-reviews", null)).toBe("#reviews");
    expect(runtime.tabHashFor("tab-epochs", "e4/000-baseline")).toBe(
      "#e4/000-baseline",
    );
    expect(
      runtime.largestDaysChart(
        ["2026-04-01", "2026-04-02"],
        [0, 3],
        [0, 0],
        1,
        10,
      ).peak,
    ).toBe("Largest: Apr 2, 2026: +3 lines (+3 source, 0 test)");
    expect(
      runtime.transitionTimeSeriesControl(
        { status: "static" },
        { type: "enable" },
      ),
    ).toEqual({ status: "active", window: "all", ma: "off" });
    expect(runtime.computeMovingAverage([2, 4, 6], 2)).toEqual([2, 3, 5]);
    expect(
      runtime.transitionCheckpointCompare(
        { status: "static" },
        { type: "enable", baselineKey: "a", targetKey: "b" },
        ["a", "b"],
      ),
    ).toEqual({ status: "comparing", baselineKey: "a", targetKey: "b" });
  });
});
