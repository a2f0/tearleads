import { describe, expect, test } from "bun:test";
import {
  RUST_CORE_BENCHMARK_SCHEMA_VERSION,
  type RustCoreOperationBenchmark,
  type RustCoreRunEntry,
} from "./schema";
import {
  computeGeoMean,
  measureMedianOpMs,
  parseExistingLedger,
  summarizeRunTotals,
  upsertBenchmarkRun,
} from "./stats";

function makeOp(
  id: string,
  jsBaselineMs: number,
  rustWasmMs: number,
  activeCryptoMs: number,
  activeBackend: "js" | "rust-wasm" = "js",
): RustCoreOperationBenchmark {
  return {
    id,
    slice: "ML-DSA-87",
    label: id,
    unit: "ms",
    iterationsPerSample: 10,
    samples: 5,
    jsBaselineMs,
    rustWasmMs,
    activeCryptoMs,
    speedup: Math.round((jsBaselineMs / rustWasmMs) * 100) / 100,
    activeSpeedup: Math.round((jsBaselineMs / activeCryptoMs) * 100) / 100,
    activeBackend,
  };
}

describe("rustCore benchmark stats", () => {
  test("computes geometric mean and run totals", () => {
    expect(computeGeoMean([4, 9])).toBe(6);
    expect(computeGeoMean([])).toBe(1);
    expect(() => computeGeoMean([0, 4])).toThrow();

    const ops = [
      makeOp("a", 10, 2, 10, "js"),
      makeOp("b", 20, 2, 2, "rust-wasm"),
    ];
    const totals = summarizeRunTotals(ops);
    expect(totals.totalJsMs).toBe(30);
    expect(totals.totalRustWasmMs).toBe(4);
    expect(totals.totalActiveMs).toBe(12);
    expect(totals.geoMeanSpeedup).toBe(7.07);
    expect(totals.activeGeoMeanSpeedup).toBe(3.16);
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
  });

  test("upserts runs by id preserving insertion order", () => {
    const ops = [makeOp("a", 8, 1, 8, "js")];
    const baseEntry: RustCoreRunEntry = {
      id: "000-baseline",
      label: "Baseline",
      recordedAt: "2026-12-06T00:00:00.000Z",
      revision: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      runtime: { bun: "1.4.3", platform: "darwin", arch: "arm64", cpu: null },
      wasm: { rawBytes: 111821, gzipBytes: 48416 },
      ...summarizeRunTotals(ops),
      operations: ops,
    };
    const first = upsertBenchmarkRun(null, baseEntry);
    expect(first.schemaVersion).toBe(RUST_CORE_BENCHMARK_SCHEMA_VERSION);
    expect(first.runs).toHaveLength(1);

    const updated = upsertBenchmarkRun(first, {
      ...baseEntry,
      label: "Updated Baseline",
    });
    expect(updated.runs).toHaveLength(1);
    expect(updated.runs[0]?.label).toBe("Updated Baseline");

    const appended = upsertBenchmarkRun(updated, {
      ...baseEntry,
      id: "001-wired",
      label: "Wired",
    });
    expect(appended.runs).toHaveLength(2);
    expect(appended.runs.map((r) => r.id)).toEqual([
      "000-baseline",
      "001-wired",
    ]);

    const reparsed = parseExistingLedger(
      JSON.stringify(appended),
      "benchmarks.json",
    );
    expect(reparsed.runs).toHaveLength(2);
    expect(() =>
      parseExistingLedger("<<< conflict", "benchmarks.json"),
    ).toThrow();
    expect(() =>
      parseExistingLedger(
        JSON.stringify({ schemaVersion: 99, updatedAt: "now", runs: [] }),
        "benchmarks.json",
      ),
    ).toThrow("Unsupported rust-core ledger schemaVersion");
    expect(() =>
      parseExistingLedger(
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: "now",
          runs: [{ id: "bad" }],
        }),
        "benchmarks.json",
      ),
    ).toThrow("Malformed run entry");
  });
});
