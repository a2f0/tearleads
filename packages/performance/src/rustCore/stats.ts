import { median } from "../median";
import type { RustCoreOperationBenchmark, RustCoreRunTotals } from "./schema";

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Nanosecond resolution: the hash operations take about a microsecond. */
function roundMs(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/**
 * `baselineMs / measuredMs` to two decimals, never below 0.01: a ratio that
 * rounds to zero (a zero baseline reading, or an arm over 200 times slower)
 * would otherwise poison the geometric mean, which needs positive values.
 */
export function speedupOver(baselineMs: number, measuredMs: number): number {
  return Math.max(0.01, round2(baselineMs / Math.max(measuredMs, 0.000001)));
}

/**
 * Measures the median per-operation latency in milliseconds across `samples`
 * batches of `iterations` executions after `warmup` unmeasured runs. Only a
 * returned promise is awaited, so a synchronous operation is not charged a
 * microtask per call.
 */
export async function measureMedianOpMs(
  fn: () => void | Promise<void>,
  iterations: number,
  samples: number,
  warmup = 2,
): Promise<number> {
  if (iterations < 1 || samples < 1) {
    throw new Error("iterations and samples must be at least 1");
  }
  for (let i = 0; i < warmup; i++) {
    const pending = fn();
    if (pending instanceof Promise) await pending;
  }
  const perOpSamples: number[] = [];
  for (let s = 0; s < samples; s++) {
    const start = performance.now();
    for (let i = 0; i < iterations; i++) {
      const pending = fn();
      if (pending instanceof Promise) await pending;
    }
    const elapsedMs = performance.now() - start;
    perOpSamples.push(elapsedMs / iterations);
  }
  return roundMs(median(perOpSamples));
}

export function computeGeoMean(values: readonly number[]): number {
  if (values.length === 0) return 1;
  let logSum = 0;
  for (const value of values) {
    if (!(value > 0) || !Number.isFinite(value)) {
      throw new Error(
        `Expected positive finite value for geometric mean, got ${value}`,
      );
    }
    logSum += Math.log(value);
  }
  return round2(Math.exp(logSum / values.length));
}

function sumMs(values: readonly number[]): number {
  return roundMs(values.reduce((sum, value) => sum + value, 0));
}

/**
 * Totals over the operations that have a Rust arm, and the active speedup
 * over those whose active backend is `rust-wasm`; see `RustCoreRunTotals`.
 */
export function summarizeRunTotals(
  operations: readonly RustCoreOperationBenchmark[],
): RustCoreRunTotals {
  const compared = operations.flatMap((op) =>
    op.rustWasmMs === null || op.speedup === null
      ? []
      : [
          {
            activeCryptoMs: op.activeCryptoMs,
            jsBaselineMs: op.jsBaselineMs,
            rustWasmMs: op.rustWasmMs,
            speedup: op.speedup,
          },
        ],
  );
  const migrated = operations.filter((op) => op.activeBackend === "rust-wasm");
  return {
    geoMeanSpeedup: computeGeoMean(compared.map((op) => op.speedup)),
    activeGeoMeanSpeedup: computeGeoMean(
      migrated.map((op) => op.activeSpeedup),
    ),
    totalJsMs: sumMs(compared.map((op) => op.jsBaselineMs)),
    totalRustWasmMs: sumMs(compared.map((op) => op.rustWasmMs)),
    totalActiveMs: sumMs(compared.map((op) => op.activeCryptoMs)),
  };
}
