import { describe, expect, test } from "bun:test";
import {
  type CheckpointCompareState,
  type CompareCheckpointRecord,
  type CompareMetricSpec,
  compareCheckpoints,
  renderCheckpointCompareHtml,
  transitionCheckpointCompare,
} from "./checkpoints/checkpointCompareLogic";
import {
  computeMovingAverage,
  filterDatesByWindow,
  projectDateFraction,
  sliceSeries,
  type TimeSeriesControlState,
  transitionTimeSeriesControl,
} from "./timeSeriesLogic";

describe("timeSeriesLogic state machine & analytical helpers", () => {
  test("time-series control state machine transitions cleanly across all events", () => {
    let state: TimeSeriesControlState = { status: "static" };
    expect(
      transitionTimeSeriesControl(state, { type: "setWindow", window: "30d" }),
    ).toEqual({ status: "static" });
    expect(
      transitionTimeSeriesControl(state, { type: "setMa", ma: "7d" }),
    ).toEqual({ status: "static" });
    expect(transitionTimeSeriesControl(state, { type: "reset" })).toEqual({
      status: "static",
    });

    state = transitionTimeSeriesControl(state, { type: "enable" });
    expect(state).toEqual({ status: "active", window: "all", ma: "off" });

    state = transitionTimeSeriesControl(state, {
      type: "setWindow",
      window: "30d",
    });
    expect(state).toEqual({ status: "active", window: "30d", ma: "off" });

    state = transitionTimeSeriesControl(state, { type: "setMa", ma: "7d" });
    expect(state).toEqual({ status: "active", window: "30d", ma: "7d" });

    // Enable while already active keeps current selection.
    expect(transitionTimeSeriesControl(state, { type: "enable" })).toEqual(
      state,
    );

    state = transitionTimeSeriesControl(state, {
      type: "setWindow",
      window: "90d",
    });
    state = transitionTimeSeriesControl(state, { type: "setMa", ma: "30d" });
    expect(state).toEqual({ status: "active", window: "90d", ma: "30d" });

    state = transitionTimeSeriesControl(state, { type: "reset" });
    expect(state).toEqual({ status: "active", window: "all", ma: "off" });
  });

  test("filters dates by 30d/90d/All windows, computes moving averages, and projects milestone dates", () => {
    const dates = [
      "2026-08-01",
      "2026-10-01",
      "2026-11-25",
      "2026-12-10",
      "2026-12-20",
    ];
    const win30 = filterDatesByWindow(dates, "30d");
    expect(sliceSeries(dates, win30.startIndex, win30.endIndex)).toEqual([
      "2026-11-25",
      "2026-12-10",
      "2026-12-20",
    ]);
    const win90 = filterDatesByWindow(dates, "90d");
    expect(sliceSeries(dates, win90.startIndex, win90.endIndex)).toEqual([
      "2026-10-01",
      "2026-11-25",
      "2026-12-10",
      "2026-12-20",
    ]);
    const winAll = filterDatesByWindow(dates, "all");
    expect(sliceSeries(dates, winAll.startIndex, winAll.endIndex)).toEqual(
      dates,
    );
    expect(filterDatesByWindow([], "30d")).toEqual({
      startIndex: 0,
      endIndex: -1,
    });
    // Sparse history keeps at least 2 points so line paths stay drawable.
    expect(filterDatesByWindow(["2026-01-01", "2026-12-20"], "30d")).toEqual({
      startIndex: 0,
      endIndex: 1,
    });

    // Sample-based trailing MA.
    expect(computeMovingAverage([10, 20, 30, 40], 2)).toEqual([10, 15, 25, 35]);
    expect(computeMovingAverage([], 7)).toEqual([]);
    // Calendar-aware trailing 7-day MA excludes points >= 7 days earlier.
    expect(
      computeMovingAverage([10, 20, 30, 40], 7, [
        "2026-12-01",
        "2026-12-03",
        "2026-12-15",
        "2026-12-18",
      ]),
    ).toEqual([10, 15, 30, 35]);

    expect(projectDateFraction(dates, "2026-07-01")).toBeNull();
    expect(projectDateFraction(dates, "2026-12-25")).toBeNull();
    expect(projectDateFraction(dates, "2026-08-01")).toBe(0);
    expect(projectDateFraction(dates, "2026-12-20")).toBe(1);
    expect(projectDateFraction(dates, "2026-12-15")).toBeCloseTo(0.875, 6);
  });
});

describe("checkpointCompareLogic state machine & A -> B diff", () => {
  test("transitions through static, comparing, swap, same, and selectTarget states", () => {
    const valid = ["e2/000-base", "e4/000-base", "e5/001-opt"];
    let state: CheckpointCompareState = { status: "static" };
    expect(
      transitionCheckpointCompare(
        state,
        { type: "setBaseline", key: "e2/000-base" },
        valid,
      ),
    ).toEqual({ status: "static" });

    state = transitionCheckpointCompare(
      state,
      { type: "enable", baselineKey: "e4/000-base", targetKey: "e5/001-opt" },
      valid,
    );
    expect(state).toEqual({
      status: "comparing",
      baselineKey: "e4/000-base",
      targetKey: "e5/001-opt",
    });

    state = transitionCheckpointCompare(state, { type: "swap" }, valid);
    expect(state).toEqual({
      status: "comparing",
      baselineKey: "e5/001-opt",
      targetKey: "e4/000-base",
    });

    state = transitionCheckpointCompare(
      state,
      { type: "setBaseline", key: "e4/000-base" },
      valid,
    );
    expect(state).toEqual({ status: "same", checkpointKey: "e4/000-base" });

    state = transitionCheckpointCompare(
      state,
      {
        type: "selectTarget",
        targetKey: "e5/001-opt",
        defaultBaselineKey: "e4/000-base",
      },
      valid,
    );
    expect(state).toEqual({
      status: "comparing",
      baselineKey: "e4/000-base",
      targetKey: "e5/001-opt",
    });

    // Selecting first checkpoint with no previous settles into `same`.
    expect(
      transitionCheckpointCompare(
        state,
        {
          type: "selectTarget",
          targetKey: "e2/000-base",
          defaultBaselineKey: null,
        },
        valid,
      ),
    ).toEqual({ status: "same", checkpointKey: "e2/000-base" });

    // Unknown checkpoint key is ignored.
    expect(
      transitionCheckpointCompare(
        state,
        { type: "setTarget", key: "unknown/000" },
        valid,
      ),
    ).toEqual(state);
  });

  test("computes cross-epoch metric and wire-waste deltas and renders HTML diff", () => {
    const specs: readonly CompareMetricSpec[] = [
      {
        key: "canaries.responseBytes",
        dimension: "Wire",
        label: "Canary response bytes",
        unit: "B",
        direction: "lower-is-better",
        noiseThresholdPct: 0.5,
      },
      {
        key: "canaries.apiStatements",
        dimension: "API DB",
        label: "Canary API SQL",
        unit: "stmts",
        direction: "lower-is-better",
        noiseThresholdPct: 0.5,
      },
      {
        key: "inventory.postgres.tables",
        dimension: "Schema",
        label: "PG tables",
        unit: "tables",
        direction: "neutral",
        noiseThresholdPct: 0,
      },
    ];
    const wireSpecs = [
      { key: "echoBytes", label: "Echoed bytes", unit: "B" },
    ] as const;
    const baseCp: CompareCheckpointRecord = {
      key: "e2/000-base",
      epoch: 2,
      shortName: "E2·000",
      label: "Epoch 2 base",
      values: {
        "canaries.responseBytes": 200_000,
        "canaries.apiStatements": 100,
        "inventory.postgres.tables": 20,
      },
      wireWaste: { echoBytes: 40_000 },
    };
    const targetCp: CompareCheckpointRecord = {
      key: "e5/001-opt",
      epoch: 5,
      shortName: "E5·001",
      label: "Epoch 5 opt",
      values: {
        "canaries.responseBytes": 100_000,
        "canaries.apiStatements": 120,
        "inventory.postgres.tables": 25,
      },
      wireWaste: { echoBytes: 10_000 },
    };
    const diff = compareCheckpoints(specs, wireSpecs, baseCp, targetCp);
    expect(diff.crossEpoch).toBe(true);
    expect(diff.counts).toEqual({
      improved: 1,
      regressed: 1,
      changed: 1,
      unchanged: 0,
      baseline: 0,
    });
    expect(diff.wireRows[0]?.pct).toBe(-75);

    const html = renderCheckpointCompareHtml(
      specs,
      wireSpecs,
      baseCp,
      targetCp,
    );
    expect(html).toContain("cross-epoch E2 → E5");
    expect(html).toContain("1 improved");
    expect(html).toContain("1 regressed");
    expect(html).toContain("-50.0%");
    expect(html).toContain("+20.0%");
    expect(html).toContain("Wire waste (E2·000 → E5·001)");
    expect(html).toContain("-75.0%");

    const sameHtml = renderCheckpointCompareHtml(
      specs,
      wireSpecs,
      baseCp,
      baseCp,
    );
    expect(sameHtml).toContain("Choose two different checkpoints");
  });
});
