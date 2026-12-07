import { describe, expect, test } from "bun:test";
import {
  computeGeoMean,
  measureMedianOpMs,
  speedupOver,
  summarizeRunTotals,
} from "./stats";
import { comparedOp, jsOnlyOp } from "./testFixtures";

describe("rustCore benchmark stats", () => {
  test("computes geometric mean and run totals", () => {
    expect(computeGeoMean([4, 9])).toBe(6);
    expect(computeGeoMean([])).toBe(1);
    expect(() => computeGeoMean([0, 4])).toThrow();

    const ops = [
      comparedOp("a", 10, 2, 10, "js"),
      comparedOp("b", 20, 2, 2, "rust-wasm"),
    ];
    const totals = summarizeRunTotals(ops);
    expect(totals.totalJsMs).toBe(30);
    expect(totals.totalRustWasmMs).toBe(4);
    expect(totals.totalActiveMs).toBe(12);
    expect(totals.geoMeanSpeedup).toBe(7.07);
    // Only "b" has migrated, so only its active speedup counts.
    expect(totals.activeGeoMeanSpeedup).toBe(10);
  });

  test("operations without a Rust arm stay out of every Rust total", () => {
    const compared = [
      comparedOp("a", 10, 2, 10, "js"),
      comparedOp("b", 20, 2, 2, "rust-wasm"),
    ];
    const withJsOnly = [...compared, jsOnlyOp("c", 1000, 2000)];
    expect(summarizeRunTotals(withJsOnly)).toEqual(
      summarizeRunTotals(compared),
    );
    expect(summarizeRunTotals([jsOnlyOp("c", 1000)])).toEqual({
      geoMeanSpeedup: 1,
      activeGeoMeanSpeedup: 1,
      totalJsMs: 0,
      totalRustWasmMs: 0,
      totalActiveMs: 0,
    });
  });

  test("measures median per-op milliseconds", async () => {
    let calls = 0;
    const ms = await measureMedianOpMs(
      () => {
        calls++;
      },
      5,
      3,
      2,
    );
    expect(calls).toBe(2 + 5 * 3);
    expect(ms).toBeGreaterThanOrEqual(0);

    let asyncCalls = 0;
    await measureMedianOpMs(
      async () => {
        await Promise.resolve();
        asyncCalls++;
      },
      4,
      2,
      1,
    );
    expect(asyncCalls).toBe(1 + 4 * 2);
    await expect(measureMedianOpMs(() => {}, 0, 1)).rejects.toThrow(
      "at least 1",
    );
  });

  test("a speedup is always positive, so a geometric mean can hold it", () => {
    expect(speedupOver(10, 4)).toBe(2.5);
    // A zero reading on either side, and an arm over 200 times slower.
    expect(Number.isFinite(speedupOver(10, 0))).toBe(true);
    expect(speedupOver(0, 4)).toBe(0.01);
    expect(speedupOver(0, 0)).toBe(0.01);
    expect(speedupOver(1, 1000)).toBe(0.01);
    expect(() =>
      computeGeoMean([speedupOver(0, 4), speedupOver(1, 1000)]),
    ).not.toThrow();
  });
});
