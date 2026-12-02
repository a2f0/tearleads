import { describe, expect, test } from "bun:test";
import * as pageLogic from "./pageLogic";
import {
  buildSvgAreaPath,
  buildSvgLinePath,
  chosenSummary,
  nextTooltip,
  placeTooltip,
  resolveHashRoute,
  stepGrid,
  sumSelectedSeries,
  type TooltipState,
} from "./pageLogic";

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

  test("resolves section and checkpoint hash routes and filter summaries", () => {
    expect(resolveHashRoute("#codebase", ["e4/000-baseline"])).toEqual({
      section: "codebase",
    });
    expect(resolveHashRoute("#api", ["e4/000-baseline"])).toEqual({
      section: "api",
    });
    expect(resolveHashRoute("#e4/000-baseline", ["e4/000-baseline"])).toEqual({
      section: "epochs",
      checkpointKey: "e4/000-baseline",
    });
    expect(resolveHashRoute("#unknown", ["e4/000-baseline"])).toBeNull();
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
    const source = Object.values(pageLogic)
      .filter((value) => typeof value === "function")
      .map((fn) => fn.toString())
      .join("\n");
    const factory = new Function(
      `${source}\nreturn { nextTooltip, buildSvgAreaPath, formatShortIsoDate, resolveHashRoute };`,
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
  });
});
